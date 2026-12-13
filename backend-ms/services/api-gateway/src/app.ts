import express, { Express, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import * as grpc from '@grpc/grpc-js';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import jwt from 'jsonwebtoken';
import swaggerUi from 'swagger-ui-express';
import { correlationIdMiddleware } from './shared/presentation/request-context.js';
import { createTracingMiddleware, isServerShuttingDown } from './shared/infrastructure/telemetry.js';
import { getMultiTenancyConfig, tenantContextMiddleware } from './shared/presentation/tenant.middleware.js';
import {
  rateLimiter,
  RateLimitViolationInfo
} from './shared/presentation/rate-limiter.middleware.js';
import { errorHandlerMiddleware, NotFoundError } from './shared/presentation/error-handler.middleware.js';
import {
  parseCookies,
  csrfProtectionMiddleware,
  handleCsrfTokenEndpoint
} from './shared/presentation/csrf.middleware.js';
import { ApiResponse } from './shared/presentation/standard-response.js';
import { createServiceMetrics } from './shared/presentation/metrics.middleware.js';
import { logger } from './shared/infrastructure/logger.js';
import { swaggerRestDoc } from './docs/swagger-rest.js';
import { swaggerGrpcDoc } from './docs/swagger-grpc.js';
import { swaggerCombinedDoc } from './docs/swagger-combined.js';
import { swaggerBackofficeDoc } from './docs/swagger-backoffice.js';
import {
  assertProductionSecrets,
  getInternalServiceSecret,
  getJwtPublicKey,
  getJwtSecret,
  isProductionEnv
} from './shared/infrastructure/config/secrets.config.js';
import { safeCompare, signGatewayContext } from './shared/presentation/gateway-signature.js';
import { JwksVerifier } from './infrastructure/security/jwks-verifier.js';
import { redisClient } from './shared/infrastructure/cache/redis-client.js';
import {
  HttpHealthResult,
  HttpUpstreamProxyManager
} from './infrastructure/proxy/http-upstream-proxy.js';
import {
  GRPC_SERVICE_DEFINITIONS,
  GrpcGatewayClientManager,
  GrpcHealthResult,
  ServiceKey
} from './grpc/grpc-gateway.client.js';

export interface ApiGatewayDependencies {
  upstreamTransport?: 'http2' | 'grpc';
  grpcTargets?: Partial<Record<ServiceKey, string>>;
  grpcClientManager?: GrpcGatewayClientManager;
  httpTargets?: Partial<Record<ServiceKey, string>>;
  httpProxyManager?: HttpUpstreamProxyManager;
  jwksVerifier?: JwksVerifier;
  isSessionRevoked?: (sessionId: string) => Promise<boolean>;
}

const SKIP_FORWARD_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'accept-encoding',
  'upgrade',
  'http2-settings'
]);

const SKIP_FORWARD_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'content-encoding',
  'upgrade'
]);

export function createApp(deps: ApiGatewayDependencies = {}): {
  app: Express;
  grpcManager: GrpcGatewayClientManager;
  httpProxy: HttpUpstreamProxyManager;
  upstreamTransport: 'http2' | 'grpc';
} {
  assertProductionSecrets({
    serviceName: 'api-gateway',
    requireJwtPublicKeyOrJwks: true
  });

  const app = express();
  const hasExplicitGrpcInjection = Boolean(deps.grpcClientManager || deps.grpcTargets);
  const upstreamTransport: 'http2' | 'grpc' =
    deps.upstreamTransport ||
    (hasExplicitGrpcInjection ? 'grpc' : undefined) ||
    (process.env.GATEWAY_UPSTREAM_TRANSPORT?.trim().toLowerCase() === 'grpc' ? 'grpc' : 'http2');
  const useHttpUpstream = upstreamTransport === 'http2';

  const grpcManager = deps.grpcClientManager || new GrpcGatewayClientManager(deps.grpcTargets);
  const httpProxy = deps.httpProxyManager || new HttpUpstreamProxyManager(deps.httpTargets);
  const jwksVerifier = deps.jwksVerifier || new JwksVerifier();

  const checkSessionRevoked =
    deps.isSessionRevoked ||
    (async (sessionId: string): Promise<boolean> => {
      if (!redisClient.isEnabled()) return false;
      const revokedFlag = await redisClient.get(`sso:revoked:${sessionId}`);
      return revokedFlag !== null;
    });

  if (!isProductionEnv() && !getJwtPublicKey() && !jwksVerifier.isConfigured()) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    process.env.JWT_PUBLIC_KEY = publicKey;
    process.env.JWT_PRIVATE_KEY = privateKey;
  }

  app.set('trust proxy', 1);

  // Security: Strip untrusted client headers to prevent identity/tenant spoofing / privilege escalation (V1)
  app.use((req: Request, _res: Response, next: NextFunction) => {
    delete req.headers['x-user-id'];
    delete req.headers['x-user-email'];
    delete req.headers['x-user-role'];
    delete req.headers['x-internal-secret'];
    delete req.headers['x-gateway-signature'];
    delete req.headers['x-gateway-timestamp'];
    delete req.headers['x-gateway-nonce'];
    delete req.headers['x-tenant-verified'];
    delete req.headers['x-auth-method'];
    delete req.headers['x-federated-provider'];
    delete req.headers['x-session-id'];
    next();
  });

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          scriptSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'blob:', 'https://validator.swagger.io']
        }
      },
      crossOriginEmbedderPolicy: false
    })
  );

  const reportSecurityEventToAudit = (
    req: Request,
    event: {
      action: string;
      severity: 'WARN' | 'CRITICAL';
      resource: string;
      details: Record<string, unknown>;
    }
  ): void => {
    const correlationId = req.context?.correlationId || `sec-${Date.now()}`;
    const payload = JSON.stringify({
      actorEmail: 'gateway-security@system.internal',
      action: event.action,
      resource: event.resource,
      severity: event.severity,
      ipAddress: req.ip || req.socket?.remoteAddress || 'unknown',
      correlationId,
      details: {
        method: req.method,
        path: req.originalUrl || req.path,
        userAgent: req.header('user-agent') || 'unknown',
        ...event.details
      }
    });

    const internalSecret = (() => {
      try {
        return getInternalServiceSecret();
      } catch {
        return '';
      }
    })();
    const sigHeaders = signGatewayContext({
      method: 'POST',
      path: '/api/v1/audit/logs',
      tenantId: 'default'
    });
    const dispatchReq = {
      method: 'POST',
      path: '/api/v1/audit/logs',
      headers: {
        'content-type': 'application/json',
        'x-correlation-id': correlationId,
        'x-gateway-protocol': upstreamTransport,
        'x-internal-secret': internalSecret,
        ...sigHeaders
      },
      body: Buffer.from(payload, 'utf8'),
      clientIp: req.ip || '',
      correlationId
    };
    const dispatchPromise = useHttpUpstream
      ? httpProxy.dispatch('audit', dispatchReq)
      : grpcManager.dispatch('audit', dispatchReq, {
        'x-correlation-id': correlationId,
        'x-gateway-protocol': 'grpc',
        'x-internal-secret': internalSecret,
        ...sigHeaders
      });
    void dispatchPromise.catch((err) => {
      logger.warn('Unable to forward security event to audit-service', {
        action: event.action,
        error: err instanceof Error ? err.message : String(err)
      });
    });
  };

  const handleGatewayRateLimitViolation = (
    resource: string,
    action: string
  ) => (req: Request, info: RateLimitViolationInfo): void => {
    if (!info.firstViolationInWindow) return;
    logger.warn(`Gateway rate-limit breach: ${action}`, {
      ip: info.ip,
      path: req.originalUrl,
      count: info.count,
      max: info.max
    });
    reportSecurityEventToAudit(req, {
      action,
      severity: 'CRITICAL',
      resource,
      details: {
        requestCount: info.count,
        limit: info.max,
        windowMs: info.windowMs
      }
    });
  };

  const gatewayRateLimiter = rateLimiter({
    windowMs: 60000,
    max: 300,
    onLimitExceeded: handleGatewayRateLimitViolation('ApiGateway', 'DDOS_RATE_LIMIT_BREACH')
  });

  const strictAuthRateLimiter = rateLimiter({
    windowMs: 60000,
    max: 15,
    message: 'Too many authentication attempts. Please try again after 1 minute.',
    onLimitExceeded: handleGatewayRateLimitViolation('IamAuthGateway', 'AUTH_BRUTE_FORCE_DETECTED')
  });

  const auditRateLimiter = rateLimiter({
    windowMs: 60000,
    max: parseInt(process.env.AUDIT_GATEWAY_RATE_LIMIT_MAX || '90', 10),
    message: 'Too many audit telemetry requests. Incident reported to security monitor.',
    onLimitExceeded: handleGatewayRateLimitViolation('AuditGateway', 'DDOS_RATE_LIMIT_BREACH')
  });

  // Centralized JWT Auth, Multi-Tenant & Identity Propagation Middleware
  const authPropagation = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const mtConfig = getMultiTenancyConfig();
    let token: string | undefined;

    const authHeader = req.header('Authorization');
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7);
      (req as any).isCookieAuthenticated = false;
      (req as any).authType = 'bearer';
    } else if (req.headers.cookie) {
      const cookies = parseCookies(req.headers.cookie);
      const cookieToken = cookies['auth_token'] || cookies['accessToken'];
      if (cookieToken) {
        token = cookieToken;
        (req as any).isCookieAuthenticated = true;
        (req as any).authType = 'cookie';
      } else {
        (req as any).isCookieAuthenticated = false;
        (req as any).authType = 'anonymous';
      }
    } else {
      (req as any).isCookieAuthenticated = false;
      (req as any).authType = 'anonymous';
    }

    if (token) {
      const requestedTenantId = req.header(mtConfig.tenantHeader)?.trim();

      const applyIdentity = (claims: {
        userId: string;
        email?: string;
        role?: string;
        tenantId?: string;
        tenantSlug?: string;
        authMethod?: string;
        provider?: string;
      }): boolean => {
        const tokenTenantId = mtConfig.enabled
          ? (claims.tenantId || mtConfig.defaultTenantId)
          : mtConfig.defaultTenantId;

        const controlCharPattern = /[\u0000-\u001f\u007f]/;
        const rawClaims = [
          claims.userId,
          claims.email,
          claims.role,
          claims.tenantId,
          claims.tenantSlug,
          claims.authMethod,
          claims.provider
        ];
        if (rawClaims.some((val) => typeof val === 'string' && controlCharPattern.test(val))) {
          res.status(403).json({
            status: false,
            success: false,
            message: 'Forbidden: Malformed identity claim',
            data: null,
            error: {
              code: 'FORBIDDEN',
              message: 'Control characters are not permitted in token claims'
            },
            errors: [{ code: 'FORBIDDEN', message: 'Control characters are not permitted in token claims' }]
          });
          return false;
        }

        if (mtConfig.enabled && requestedTenantId && requestedTenantId !== tokenTenantId) {
          res.status(403).json({
            success: false,
            error: {
              code: 'TENANT_MISMATCH',
              message: 'Requested tenant header does not match authenticated JWT tenant'
            }
          });
          return false;
        }

        (req as any).user = {
          id: claims.userId,
          email: claims.email || '',
          role: claims.role || 'USER',
          tenantId: tokenTenantId,
          tenantSlug: claims.tenantSlug,
          authMethod: claims.authMethod || 'LOCAL',
          federatedProvider: claims.provider
        };

        req.headers['x-user-id'] = claims.userId;
        req.headers['x-user-email'] = claims.email || '';
        req.headers['x-user-role'] = claims.role || 'USER';
        req.headers[mtConfig.tenantHeader] = tokenTenantId;
        if (claims.tenantSlug) {
          req.headers[mtConfig.tenantSlugHeader] = claims.tenantSlug;
        }
        req.headers['x-tenant-verified'] = 'true';
        req.headers['x-auth-method'] = claims.authMethod || 'LOCAL';
        if (claims.provider) {
          req.headers['x-federated-provider'] = claims.provider;
        }
        return true;
      };

      if (process.env.VERIFY_TOKEN_VIA_GRPC === 'true') {
        try {
          const grpcResult = await grpcManager.verifyToken(token, mtConfig.enabled ? requestedTenantId : undefined);
          if (grpcResult?.valid) {
            const ok = applyIdentity({
              userId: grpcResult.data?.userId || grpcResult.userId,
              email: grpcResult.data?.email || grpcResult.email,
              role: grpcResult.data?.role || grpcResult.role,
              tenantId: grpcResult.data?.tenantId || grpcResult.tenantId,
              tenantSlug: grpcResult.data?.tenantSlug || grpcResult.tenantSlug,
              authMethod: grpcResult.data?.authMethod || grpcResult.authMethod,
              provider: grpcResult.data?.provider
            });
            if (!ok) return;
            next();
            return;
          }
          if (grpcResult?.errors?.some((e: any) => e.code === 'TENANT_MISMATCH')) {
            res.status(403).json({
              success: false,
              error: {
                code: 'TENANT_MISMATCH',
                message: 'Requested tenant header does not match authenticated JWT tenant'
              }
            });
            return;
          }
        } catch {
          // Fall through to local JWT verification if IAM gRPC is temporarily unreachable
        }
      }

      let decoded: any = null;
      try {
        const complete = jwt.decode(token, { complete: true }) as any;
        if (!complete || !complete.header) {
          throw new Error('Malformed JWT structure');
        }
        const alg = complete.header.alg;
        const kid = complete.header.kid as string | undefined;
        const configuredAlg = process.env.JWT_ALGORITHM?.trim().toUpperCase();
        const expectedAlg = isProductionEnv() ? 'RS256' : configuredAlg;

        if (expectedAlg === 'RS256') {
          if (alg !== 'RS256') {
            throw new Error(`JWT algorithm mismatch: token header '${alg}' does not match pinned 'RS256'`);
          }
          const pubKey = (await jwksVerifier.getPublicKeyForKid(kid)) || getJwtPublicKey();
          if (!pubKey) {
            throw new Error('RS256 public key is not configured');
          }
          decoded = jwt.verify(token, pubKey, { algorithms: ['RS256'] });
        } else if (expectedAlg === 'HS256') {
          if (alg !== 'HS256') {
            throw new Error(`JWT algorithm mismatch: token header '${alg}' does not match pinned 'HS256'`);
          }
          decoded = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
        } else if (!expectedAlg) {
          if (alg === 'RS256') {
            const pubKey = (await jwksVerifier.getPublicKeyForKid(kid)) || getJwtPublicKey();
            if (!pubKey) {
              throw new Error('RS256 public key is not configured');
            }
            decoded = jwt.verify(token, pubKey, { algorithms: ['RS256'] });
          } else if (alg === 'HS256' && !isProductionEnv()) {
            decoded = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
          } else {
            throw new Error(`Unsupported token algorithm: ${alg}`);
          }
        } else {
          throw new Error(`Unsupported token algorithm: ${expectedAlg}`);
        }
      } catch (err: any) {
        // Invalid token - report anomaly to audit monitor and reject immediately (V10)
        reportSecurityEventToAudit(req, {
          action: 'INVALID_JWT_TOKEN_DETECTED',
          severity: 'WARN',
          resource: 'ApiGatewayAuth',
          details: { reason: err?.message || 'JWT verification failed' }
        });
        res.status(401).json({
          success: false,
          status: false,
          error: {
            code: 'INVALID_TOKEN',
            message: 'Provided authentication token is invalid or expired'
          }
        });
        return;
      }

      if (decoded) {
        if (decoded.sid && (await checkSessionRevoked(String(decoded.sid)))) {
          res.status(401).json({
            success: false,
            status: false,
            error: {
              code: 'SESSION_REVOKED',
              message: 'SSO session has been logged out or revoked'
            }
          });
          return;
        }
        if (decoded.fgp) {
          const clientFgp = req.header('x-device-fingerprint');
          if (!clientFgp || clientFgp.trim() === '') {
            reportSecurityEventToAudit(req, {
              action: 'DEVICE_FINGERPRINT_MISSING',
              severity: 'WARN',
              resource: 'ApiGatewayAuth',
              details: { reason: 'Token is bound to device fingerprint but none provided' }
            });
            res.status(401).json({
              success: false,
              status: false,
              error: {
                code: 'UNAUTHORIZED',
                message: 'Session hijacking detected: device fingerprint required'
              }
            });
            return;
          }

          const hashedClientFgp = crypto.createHash('sha256').update(clientFgp).digest('hex');
          if (!safeCompare(decoded.fgp, clientFgp) && !safeCompare(decoded.fgp, hashedClientFgp)) {
            reportSecurityEventToAudit(req, {
              action: 'SESSION_HIJACKING_DETECTED',
              severity: 'CRITICAL',
              resource: 'ApiGatewayAuth',
              details: { reason: 'Device fingerprint mismatch', tokenFgp: decoded.fgp, clientFgp }
            });
            res.status(401).json({
              success: false,
              status: false,
              error: {
                code: 'UNAUTHORIZED',
                message: 'Session hijacking detected: device fingerprint mismatch'
              }
            });
            return;
          }
        }

        const ok = applyIdentity({
          userId: decoded.sub || decoded.id,
          email: decoded.email,
          role: decoded.role,
          tenantId: decoded.tenantId || decoded.tid,
          tenantSlug: decoded.tenantSlug,
          authMethod: decoded.authMethod,
          provider: decoded.provider
        });
        if (!ok) return;
      }
    }
    next();
  };

  const corsOrigin = process.env.CORS_ORIGIN
    ? (process.env.CORS_ORIGIN.includes(',') ? process.env.CORS_ORIGIN.split(',').map((o) => o.trim()) : process.env.CORS_ORIGIN)
    : process.env.NODE_ENV === 'production'
      ? false
      : '*';
  app.use(cors({ origin: corsOrigin, credentials: true }));
  app.use(compression());

  const metrics = createServiceMetrics('api-gateway');
  for (const def of Object.values(GRPC_SERVICE_DEFINITIONS)) {
    metrics.setGauge(
      'gateway_grpc_circuit_breaker_state',
      'API Gateway circuit breaker state (0=CLOSED, 1=HALF_OPEN, 2=OPEN)',
      0,
      { target_service: def.serviceName }
    );
    metrics.setGauge(
      'gateway_upstream_circuit_breaker_state',
      'API Gateway upstream circuit breaker state (0=CLOSED, 1=HALF_OPEN, 2=OPEN)',
      0,
      { target_service: def.serviceName, transport: upstreamTransport }
    );
  }
  app.use(metrics.middleware());
  app.get('/metrics', metrics.metricsHandler());

  app.use(correlationIdMiddleware);
  app.use(createTracingMiddleware('api-gateway'));
  app.use(tenantContextMiddleware());
  app.use(authPropagation);
  app.use(csrfProtectionMiddleware);
  app.use(gatewayRateLimiter);

  const upstreamTransportLabel = useHttpUpstream ? 'http2' : 'grpc+http2';

  // Gateway Liveness Check Handler
  const handleHealth = async (req: Request, res: Response) => {
    ApiResponse.success(res, {
      req,
      statusCode: 200,
      message: 'API Gateway is healthy and operational',
      data: {
        gateway: 'api-gateway',
        version: 'v1',
        transport: upstreamTransportLabel,
        status: 'UP',
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
        mappedServices: Object.keys(GRPC_SERVICE_DEFINITIONS).length
      },
      meta: {
        further_steps: [
          'Detailed downstream health available at /api/v1/health/detailed',
          'Explore interactive documentation at /api-docs'
        ]
      }
    });
  };

  // Detailed Aggregated Downstream Health Check Handler
  const handleDetailedHealth = async (req: Request, res: Response) => {
    const checks: Record<string, GrpcHealthResult | HttpHealthResult> = {};
    let overallHealthy = true;

    const keys = Object.keys(GRPC_SERVICE_DEFINITIONS) as ServiceKey[];
    await Promise.all(
      keys.map(async (key) => {
        const result = useHttpUpstream
          ? await httpProxy.healthCheck(key, 2000)
          : await grpcManager.healthCheck(key, 2000);
        checks[key] = result;
        if (result.status !== 'UP') {
          overallHealthy = false;
        }
      })
    );

    const breakerMap = Object.fromEntries(
      keys.map((k) => [
        k,
        (useHttpUpstream ? httpProxy.getCircuitBreakerStatus(k)?.status : grpcManager.getCircuitBreakerStatus(k)?.status) ||
        'CLOSED'
      ])
    );

    if (overallHealthy) {
      ApiResponse.success(res, {
        req,
        statusCode: 200,
        message: `All microservices downstream are operational via ${upstreamTransport}`,
        data: {
          gateway: 'api-gateway',
          version: 'v1',
          transport: upstreamTransportLabel,
          services: checks,
          circuitBreakers: breakerMap
        }
      });
    } else {
      ApiResponse.error(res, {
        req,
        statusCode: 503,
        message: `One or more downstream services are degraded or unavailable`,
        errors: Object.entries(checks)
          .filter(([_, v]) => v.status !== 'UP')
          .map(([k, v]) => ({ service: k, status: v.status, target: v.target, error: v.error })),
        meta: {
          debug: { checks },
          circuitBreakers: breakerMap,
          further_steps: [
            'Check individual service HTTP/gRPC servers and container liveness',
            'Verify system health at /api/v1/health/detailed'
          ]
        }
      });
    }
  };

  const handleReadiness = (req: Request, res: Response) => {
    if (isServerShuttingDown()) {
      res.status(503).json({
        status: 'draining',
        gateway: 'api-gateway',
        timestamp: new Date().toISOString()
      });
      return;
    }
    handleHealth(req, res);
  };

  // Priority Health Endpoints (Version-Controlled + Aliases)
  app.get('/api/v1/health', handleHealth);
  app.get('/api/v1/health/detailed', handleDetailedHealth);
  app.get('/api/health', handleHealth);
  app.get('/api/health/detailed', handleDetailedHealth);
  app.get('/health', handleHealth);
  app.get(['/ready', '/health/ready'], handleReadiness);
  app.get(['/live', '/health/live'], handleHealth);
  app.get('/health/detailed', handleDetailedHealth);

  // CSRF Token Issuance Endpoints
  app.get('/api/v1/csrf-token', handleCsrfTokenEndpoint);
  app.get('/api/csrf-token', handleCsrfTokenEndpoint);

  // API Discovery & Metadata Directory Endpoints
  app.get('/', (req: Request, res: Response) => {
    ApiResponse.success(res, {
      req,
      statusCode: 200,
      message: `Enterprise Multi-Tenant API Gateway (${upstreamTransport.toUpperCase()} Upstream)`,
      data: {
        name: 'Enterprise Multi-Tenant API Gateway',
        currentVersion: 'v1',
        supportedVersions: ['v1'],
        upstreamProtocol: upstreamTransportLabel,
        endpoints: {
          api: '/api',
          v1: '/api/v1',
          backoffice: '/api/v1/backoffice',
          health: '/api/v1/health',
          detailedHealth: '/api/v1/health/detailed',
          docs: '/api-docs'
        }
      }
    });
  });

  app.get('/api', (req: Request, res: Response) => {
    ApiResponse.success(res, {
      req,
      statusCode: 200,
      message: `Enterprise Microservices Platform API Gateway (${upstreamTransport.toUpperCase()} Upstream)`,
      data: {
        currentVersion: 'v1',
        supportedVersions: ['v1'],
        upstreamProtocol: upstreamTransportLabel,
        endpoints: {
          v1: '/api/v1',
          backoffice: '/api/v1/backoffice',
          health: '/api/v1/health',
          detailedHealth: '/api/v1/health/detailed',
          docs: '/api-docs'
        }
      }
    });
  });

  app.get('/api/v1', (req: Request, res: Response) => {
    ApiResponse.success(res, {
      req,
      statusCode: 200,
      message: 'Enterprise Microservices Platform API v1 Directory',
      data: {
        version: 'v1',
        upstreamProtocol: upstreamTransportLabel,
        health: '/api/v1/health',
        detailedHealth: '/api/v1/health/detailed',
        docs: '/api-docs',
        services: {
          iam: '/api/v1/iam',
          assets: '/api/v1/assets',
          config: '/api/v1/config',
          notifications: '/api/v1/notifications',
          scheduler: '/api/v1/scheduler',
          orders: '/api/v1/orders',
          transactions: '/api/v1/transactions',
          search: '/api/v1/search',
          inventory: '/api/v1/inventory',
          ai: '/api/v1/ai',
          audit: '/api/v1/audit',
          organizations: '/api/v1/organizations',
          rbac: '/api/v1/rbac'
        },
        backoffice: {
          base: '/api/v1/backoffice',
          services: {
            iam: '/api/v1/backoffice/iam',
            orders: '/api/v1/backoffice/orders',
            inventory: '/api/v1/backoffice/inventory',
            transactions: '/api/v1/backoffice/transactions',
            assets: '/api/v1/backoffice/assets',
            audit: '/api/v1/backoffice/audit',
            config: '/api/v1/backoffice/config',
            organizations: '/api/v1/backoffice/organizations',
            rbac: '/api/v1/backoffice/rbac',
            scheduler: '/api/v1/backoffice/scheduler',
            search: '/api/v1/backoffice/search',
            notifications: '/api/v1/backoffice/notifications',
            ai: '/api/v1/backoffice/ai'
          }
        },
        upstreamMapping: useHttpUpstream ? httpProxy.getServiceMap() : grpcManager.getServiceMap(),
        grpcMapping: grpcManager.getServiceMap()
      }
    });
  });

  // Strict rate limiting on authentication routes to mitigate brute force & credential stuffing
  app.use('/api/v1/iam/login', strictAuthRateLimiter);
  app.use('/api/iam/login', strictAuthRateLimiter);
  app.use('/api/v1/iam/register', strictAuthRateLimiter);
  app.use('/api/iam/register', strictAuthRateLimiter);
  app.use('/api/v1/iam/refresh', strictAuthRateLimiter);
  app.use('/api/iam/refresh', strictAuthRateLimiter);
  app.use('/api/v1/iam/oidc/token-exchange', strictAuthRateLimiter);
  app.use('/api/iam/oidc/token-exchange', strictAuthRateLimiter);
  app.use('/api/v1/audit', auditRateLimiter);
  app.use('/api/audit', auditRateLimiter);

  // Swagger OpenAPI Documentation JSON Endpoints
  const serveOpenApiJson = (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/json');
    res.json(swaggerCombinedDoc);
  };

  const serveRestJson = (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/json');
    res.json(swaggerRestDoc);
  };

  const serveGrpcJson = (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/json');
    res.json(swaggerGrpcDoc);
  };

  const serveBackofficeJson = (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/json');
    res.json(swaggerBackofficeDoc);
  };

  app.get('/api-docs/openapi.json', serveOpenApiJson);
  app.get('/api-docs/rest.json', serveRestJson);
  app.get('/api-docs/grpc.json', serveGrpcJson);
  app.get('/api-docs/backoffice.json', serveBackofficeJson);

  // Versioned doc JSON endpoints
  app.get('/api/v1/openapi.json', serveOpenApiJson);
  app.get('/api/v1/rest.json', serveRestJson);
  app.get('/api/v1/grpc.json', serveGrpcJson);
  app.get('/api/v1/backoffice.json', serveBackofficeJson);

  // Unversioned API doc JSON endpoints
  app.get('/api/openapi.json', serveOpenApiJson);
  app.get('/api/rest.json', serveRestJson);
  app.get('/api/grpc.json', serveGrpcJson);
  app.get('/api/backoffice.json', serveBackofficeJson);

  // Swagger UI with Multi-Spec Selection (REST + gRPC + Back-Office + Combined)
  app.use(
    '/api-docs',
    swaggerUi.serve,
    swaggerUi.setup(
      swaggerCombinedDoc as swaggerUi.JsonObject,
      {
        explorer: true,
        swaggerUrls: [
          { url: '/api-docs/openapi.json', name: 'Unified Platform (REST & gRPC)' },
          { url: '/api-docs/backoffice.json', name: 'Back-Office REST APIs (Dedicated Frontend)' },
          { url: '/api-docs/rest.json', name: 'HTTP REST APIs (All Microservices)' },
          { url: '/api-docs/grpc.json', name: 'gRPC Services Contract (All Microservices :50051–:50063)' }
        ] as any,
        swaggerOptions: {
          filter: true,
          docExpansion: 'list'
        },
        customSiteTitle: 'Enterprise Microservices API & gRPC Documentation',
        customCss: `
          .swagger-ui .topbar { background-color: #0f172a; border-bottom: 2px solid #3b82f6; }
          .swagger-ui .topbar-wrapper img { content: url('https://raw.githubusercontent.com/swagger-api/swagger-ui/master/dist/favicon-32x32.png'); }
          .swagger-ui .info { margin: 25px 0; }
          .swagger-ui .info .title { color: #1e293b; font-weight: 700; }
        `
      } as swaggerUi.SwaggerUiOptions
    )
  );

  // Convenient doc redirects
  app.get('/docs', (_req: Request, res: Response) => res.redirect('/api-docs/'));
  app.get('/swagger', (_req: Request, res: Response) => res.redirect('/api-docs/'));
  app.get('/api/docs', (_req: Request, res: Response) => res.redirect('/api-docs/'));
  app.get('/api/v1/docs', (_req: Request, res: Response) => res.redirect('/api-docs/'));
  app.get('/docs/backoffice', (_req: Request, res: Response) => res.redirect('/api-docs/?urls.primaryName=Back-Office%20REST%20APIs%20(Dedicated%20Frontend)'));
  app.get('/backoffice/docs', (_req: Request, res: Response) => res.redirect('/api-docs/?urls.primaryName=Back-Office%20REST%20APIs%20(Dedicated%20Frontend)'));

  // JWKS Public Endpoint (Feature F19)
  app.get(
    [
      '/.well-known/jwks.json',
      '/jwks',
      '/api/v1/iam/.well-known/jwks.json',
      '/api/iam/.well-known/jwks.json',
      '/api/v1/iam/jwks',
      '/api/iam/jwks'
    ],
    async (_req: Request, res: Response) => {
      try {
        const upstreamJwks = await jwksVerifier.getJwksDocument();
        if (upstreamJwks && upstreamJwks.keys.length > 0) {
          res.status(200).json(upstreamJwks);
          return;
        }
        const pubKey = getJwtPublicKey();
        if (pubKey) {
          const keyObject = crypto.createPublicKey(pubKey);
          const jwk = keyObject.export({ format: 'jwk' }) as any;
          res.status(200).json({
            keys: [
              {
                kty: jwk.kty || 'RSA',
                use: 'sig',
                alg: 'RS256',
                kid: process.env.JWT_KEY_ID || 'key-rs256-1',
                n: jwk.n || '',
                e: jwk.e || 'AQAB'
              }
            ]
          });
          return;
        }
      } catch (err) {
        logger.error('Failed to export JWKS from public key', err);
      }
      res.status(200).json({ keys: [] });
    }
  );

  // Raw body parser for transparent byte-for-byte gRPC upstream dispatch
  const rawBodyParser = express.raw({ type: '*/*', limit: '10mb' });

  // Unified Upstream Dispatcher (pooled HTTP/2/HTTP keep-alive by default, or gRPC when configured)
  const createGrpcServiceDispatcher = (serviceKey: ServiceKey, serviceName: string) => {
    const target = useHttpUpstream ? httpProxy.getTarget(serviceKey) : grpcManager.getTarget(serviceKey);

    return async (req: Request, res: Response): Promise<void> => {
      const mtConfig = getMultiTenancyConfig();
      const correlationId = req.context?.correlationId || `req-${Date.now()}`;
      const forwardedHeaders: Record<string, string> = {};

      for (const [key, value] of Object.entries(req.headers)) {
        const lower = key.toLowerCase();
        if (SKIP_FORWARD_REQUEST_HEADERS.has(lower) || value === undefined) continue;
        forwardedHeaders[lower] = Array.isArray(value) ? value.map(String).join(', ') : String(value);
      }

      forwardedHeaders['x-correlation-id'] = correlationId;
      forwardedHeaders['x-request-id'] = correlationId;
      forwardedHeaders['x-gateway-protocol'] = upstreamTransport;
      if (req.context?.traceparent) {
        forwardedHeaders['traceparent'] = req.context.traceparent;
      }
      if (req.ip) {
        const existingFwd = forwardedHeaders['x-forwarded-for'];
        forwardedHeaders['x-forwarded-for'] = existingFwd ? `${existingFwd}, ${req.ip}` : req.ip;
      }

      const resolvedTenantId = (req.headers[mtConfig.tenantHeader] || req.tenant?.tenantId) as string | undefined;
      if (resolvedTenantId) {
        forwardedHeaders[mtConfig.tenantHeader] = resolvedTenantId;
      }
      const resolvedTenantSlug = (req.headers[mtConfig.tenantSlugHeader] || req.tenant?.tenantSlug) as string | undefined;
      if (resolvedTenantSlug) {
        forwardedHeaders[mtConfig.tenantSlugHeader] = resolvedTenantSlug;
      }

      const internalSecret = getInternalServiceSecret();
      const userIdStr = (req.headers['x-user-id'] as string | undefined) || undefined;
      const userRoleStr = (req.headers['x-user-role'] as string | undefined) || undefined;
      if (userIdStr) {
        forwardedHeaders['x-user-id'] = userIdStr;
        forwardedHeaders['x-user-email'] = (req.headers['x-user-email'] || '') as string;
        forwardedHeaders['x-user-role'] = userRoleStr || '';
        forwardedHeaders['x-tenant-verified'] = (req.headers['x-tenant-verified'] || 'true') as string;
        if (req.headers['x-auth-method']) {
          forwardedHeaders['x-auth-method'] = req.headers['x-auth-method'] as string;
        }
        if (req.headers['x-federated-provider']) {
          forwardedHeaders['x-federated-provider'] = req.headers['x-federated-provider'] as string;
        }
        forwardedHeaders['x-internal-secret'] = internalSecret;
      }

      const gwSig = signGatewayContext({
        method: req.method,
        path: req.originalUrl,
        userId: userIdStr,
        userRole: userRoleStr,
        tenantId: resolvedTenantId
      });
      Object.assign(forwardedHeaders, gwSig);

      if (req.headers['x-device-fingerprint']) {
        forwardedHeaders['x-device-fingerprint'] = req.headers['x-device-fingerprint'] as string;
      }

      const bodyBuffer = Buffer.isBuffer(req.body)
        ? req.body
        : req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0
          ? Buffer.from(JSON.stringify(req.body), 'utf8')
          : Buffer.alloc(0);

      const grpcMetadata: Record<string, string> = {
        'x-correlation-id': correlationId,
        'x-request-id': correlationId,
        'x-gateway-protocol': upstreamTransport,
        'x-internal-secret': internalSecret,
        ...gwSig
      };
      if (req.context?.traceparent) grpcMetadata['traceparent'] = req.context.traceparent;
      if (resolvedTenantId) grpcMetadata[mtConfig.tenantHeader] = resolvedTenantId;
      if (resolvedTenantSlug) grpcMetadata[mtConfig.tenantSlugHeader] = resolvedTenantSlug;
      if (userIdStr) {
        grpcMetadata['x-user-id'] = userIdStr;
        grpcMetadata['x-user-role'] = userRoleStr || '';
      }

      if (req.headers['x-device-fingerprint']) {
        grpcMetadata['x-device-fingerprint'] = req.headers['x-device-fingerprint'] as string;
      }

      const upstreamStartNs = process.hrtime.bigint();
      const recordUpstreamTelemetry = (statusCode: number) => {
        const durationSec = Number(process.hrtime.bigint() - upstreamStartNs) / 1e9;
        const cbStatus =
          (useHttpUpstream
            ? httpProxy.getCircuitBreakerStatus?.(serviceKey)?.status
            : grpcManager.getCircuitBreakerStatus?.(serviceKey)?.status) || 'CLOSED';
        const cbNum = cbStatus === 'OPEN' ? 2 : cbStatus === 'HALF_OPEN' ? 1 : 0;

        metrics.incCounter(
          'gateway_upstream_requests_total',
          'Total downstream dispatch requests from API Gateway',
          {
            target_service: serviceName,
            transport: upstreamTransport,
            status_code: String(statusCode),
            circuit_breaker: cbStatus
          }
        );
        metrics.observeHistogram(
          'gateway_upstream_request_duration_seconds',
          'Duration of downstream dispatch calls in seconds',
          durationSec,
          { target_service: serviceName, transport: upstreamTransport }
        );
        metrics.setGauge(
          'gateway_upstream_circuit_breaker_state',
          'API Gateway upstream circuit breaker state (0=CLOSED, 1=HALF_OPEN, 2=OPEN)',
          cbNum,
          { target_service: serviceName, transport: upstreamTransport }
        );

        if (!useHttpUpstream) {
          metrics.incCounter(
            'gateway_grpc_requests_total',
            'Total downstream gRPC dispatch requests from API Gateway',
            {
              target_service: serviceName,
              status_code: String(statusCode),
              circuit_breaker: cbStatus
            }
          );
          metrics.observeHistogram(
            'gateway_grpc_request_duration_seconds',
            'Duration of downstream gRPC dispatch calls in seconds',
            durationSec,
            { target_service: serviceName }
          );
          metrics.setGauge(
            'gateway_grpc_circuit_breaker_state',
            'API Gateway circuit breaker state (0=CLOSED, 1=HALF_OPEN, 2=OPEN)',
            cbNum,
            { target_service: serviceName }
          );
        }
      };

      try {
        const dispatchPayload = {
          method: req.method,
          path: req.originalUrl,
          headers: forwardedHeaders,
          body: bodyBuffer,
          clientIp: req.ip || '',
          correlationId
        };

        const upstream = useHttpUpstream
          ? await httpProxy.dispatch(serviceKey, dispatchPayload)
          : await grpcManager.dispatch(serviceKey, dispatchPayload, grpcMetadata);

        const upstreamStatus = upstream.statusCode || 200;
        recordUpstreamTelemetry(upstreamStatus);

        for (const [hdrKey, hdrVal] of Object.entries(upstream.headers)) {
          const lower = hdrKey.toLowerCase();
          if (SKIP_FORWARD_RESPONSE_HEADERS.has(lower) || lower.startsWith('access-control-')) continue;
          res.setHeader(hdrKey, hdrVal);
        }

        res.setHeader('x-gateway-upstream', `${serviceName}:${upstreamTransport}`);
        res.status(upstreamStatus).send(upstream.body);
      } catch (err: any) {
        const isCircuitBreaker = err?.isCircuitBreakerOpen === true;
        const isTimeout = err?.isTimeout === true || err?.code === grpc.status.DEADLINE_EXCEEDED;
        const statusCode = isCircuitBreaker ? 503 : isTimeout ? 504 : 502;
        const errorCode = isCircuitBreaker ? 'CIRCUIT_BREAKER_OPEN' : isTimeout ? 'GATEWAY_TIMEOUT' : 'BAD_GATEWAY';
        recordUpstreamTelemetry(statusCode);
        const message = isCircuitBreaker
          ? `Downstream service '${serviceName}' circuit breaker is OPEN due to repeated failures`
          : `Downstream microservice '${serviceName}' (${upstreamTransport}) is unavailable or timed out`;

        if (isCircuitBreaker && err.retryAfterSeconds) {
          res.setHeader('Retry-After', String(err.retryAfterSeconds));
        }

        logger.error(`Upstream dispatch error for ${serviceName}`, err, {
          url: req.originalUrl,
          target,
          transport: upstreamTransport,
          grpcCode: err?.code,
          isCircuitBreaker
        });

        if (!res.headersSent) {
          ApiResponse.error(res, {
            req,
            statusCode,
            message,
            errors: [
              {
                code: errorCode,
                service: serviceName,
                target,
                message: err?.details || err?.message || 'Upstream connection refused or timed out'
              }
            ],
            meta: {
              debug: { target, serviceName, transport: upstreamTransport },
              further_steps: [
                `Ensure ${serviceName} is running and reachable at ${target}`,
                'Verify system health at /api/v1/health/detailed'
              ]
            }
          });
        }
      }
    };
  };

  // Back-Office Perimeter Defense-in-Depth Guard (Feature F11)
  const backofficePerimeterGuard = (req: Request, res: Response, next: NextFunction): void => {
    const rawRole = req.headers['x-user-role'];
    const role = (Array.isArray(rawRole) ? rawRole[0] : rawRole)?.trim().toUpperCase();

    if (!role) {
      res.status(401).json({
        success: false,
        status: false,
        error: {
          code: 'UNAUTHENTICATED',
          message: 'Authentication token required for back-office access'
        }
      });
      return;
    }

    const allowedRoles = ['ADMIN', 'SUPER_ADMIN', 'SUPPORT', 'ORGANIZATION_ADMIN'];
    if (!allowedRoles.includes(role)) {
      res.status(403).json({
        success: false,
        status: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Access denied: Back-office operations require administrative privileges'
        }
      });
      return;
    }

    next();
  };

  // Mount Back-Office Perimeter Guard on /api/v1/backoffice and /api/backoffice
  app.use('/api/v1/backoffice', backofficePerimeterGuard);
  app.use('/api/backoffice', backofficePerimeterGuard);

  // Back-office discovery directory handler
  const backofficeDiscoveryHandler = (req: Request, res: Response) => {
    ApiResponse.success(res, {
      req,
      statusCode: 200,
      message: 'Enterprise Back-Office API Directory',
      data: {
        version: 'v1',
        plane: 'backoffice',
        services: {
          iam: '/api/v1/backoffice/iam',
          orders: '/api/v1/backoffice/orders',
          inventory: '/api/v1/backoffice/inventory',
          transactions: '/api/v1/backoffice/transactions',
          assets: '/api/v1/backoffice/assets',
          audit: '/api/v1/backoffice/audit',
          config: '/api/v1/backoffice/config',
          organizations: '/api/v1/backoffice/organizations',
          rbac: '/api/v1/backoffice/rbac',
          scheduler: '/api/v1/backoffice/scheduler',
          search: '/api/v1/backoffice/search',
          notifications: '/api/v1/backoffice/notifications',
          ai: '/api/v1/backoffice/ai'
        }
      }
    });
  };
  app.get(['/api/v1/backoffice', '/api/backoffice'], backofficeDiscoveryHandler);

  // Dedicated Back-Office Dispatch Route Table (Feature F11)
  const backofficeRouteMappings: Array<{ key: ServiceKey; paths: string[] }> = [
    {
      key: 'iam',
      paths: [
        '/api/v1/backoffice/iam',
        '/api/backoffice/iam',
        '/api/v1/backoffice/users',
        '/api/backoffice/users',
        '/api/v1/backoffice/roles',
        '/api/backoffice/roles'
      ]
    },
    {
      key: 'orders',
      paths: ['/api/v1/backoffice/orders', '/api/backoffice/orders']
    },
    {
      key: 'inventory',
      paths: [
        '/api/v1/backoffice/inventory',
        '/api/backoffice/inventory',
        '/api/v1/backoffice/items',
        '/api/backoffice/items'
      ]
    },
    {
      key: 'transactions',
      paths: ['/api/v1/backoffice/transactions', '/api/backoffice/transactions']
    },
    {
      key: 'assets',
      paths: ['/api/v1/backoffice/assets', '/api/backoffice/assets']
    },
    {
      key: 'audit',
      paths: ['/api/v1/backoffice/audit', '/api/backoffice/audit']
    },
    {
      key: 'config',
      paths: ['/api/v1/backoffice/config', '/api/backoffice/config']
    },
    {
      key: 'organizations',
      paths: ['/api/v1/backoffice/organizations', '/api/backoffice/organizations']
    },
    {
      key: 'rbac',
      paths: ['/api/v1/backoffice/rbac', '/api/backoffice/rbac']
    },
    {
      key: 'scheduler',
      paths: [
        '/api/v1/backoffice/scheduler',
        '/api/backoffice/scheduler',
        '/api/v1/backoffice/jobs',
        '/api/backoffice/jobs'
      ]
    },
    {
      key: 'search',
      paths: ['/api/v1/backoffice/search', '/api/backoffice/search']
    },
    {
      key: 'notifications',
      paths: ['/api/v1/backoffice/notifications', '/api/backoffice/notifications']
    },
    {
      key: 'ai',
      paths: ['/api/v1/backoffice/ai', '/api/backoffice/ai']
    }
  ];

  for (const mapping of backofficeRouteMappings) {
    const def = GRPC_SERVICE_DEFINITIONS[mapping.key];
    const dispatcher = createGrpcServiceDispatcher(mapping.key, def.serviceName);
    for (const routePath of mapping.paths) {
      app.use(routePath, rawBodyParser, dispatcher);
    }
  }

  // Mount all 11 microservices via gRPC upstream dispatch
  const serviceRouteMappings: Array<{ key: ServiceKey; paths: string[] }> = [
    { key: 'iam', paths: ['/api/v1/iam', '/api/iam'] },
    { key: 'assets', paths: ['/api/v1/assets', '/api/assets'] },
    { key: 'config', paths: ['/api/v1/config', '/api/config'] },
    { key: 'notifications', paths: ['/api/v1/notifications', '/api/notifications'] },
    { key: 'scheduler', paths: ['/api/v1/scheduler', '/api/scheduler'] },
    { key: 'orders', paths: ['/api/v1/orders', '/api/orders'] },
    { key: 'transactions', paths: ['/api/v1/transactions', '/api/transactions'] },
    { key: 'search', paths: ['/api/v1/search', '/api/search'] },
    { key: 'inventory', paths: ['/api/v1/inventory', '/api/inventory'] },
    { key: 'ai', paths: ['/api/v1/ai', '/api/ai'] },
    { key: 'audit', paths: ['/api/v1/audit', '/api/audit'] },
    { key: 'organizations', paths: ['/api/v1/organizations', '/api/organizations'] },
    { key: 'rbac', paths: ['/api/v1/rbac', '/api/rbac'] }
  ];

  for (const mapping of serviceRouteMappings) {
    const def = GRPC_SERVICE_DEFINITIONS[mapping.key];
    const dispatcher = createGrpcServiceDispatcher(mapping.key, def.serviceName);
    for (const routePath of mapping.paths) {
      app.use(routePath, rawBodyParser, dispatcher);
    }
  }

  app.use((req: Request, _res: Response, next: NextFunction) => {
    next(new NotFoundError(`API Route ${req.method} ${req.originalUrl}`));
  });

  app.use(errorHandlerMiddleware);

  return { app, grpcManager, httpProxy, upstreamTransport };
}
