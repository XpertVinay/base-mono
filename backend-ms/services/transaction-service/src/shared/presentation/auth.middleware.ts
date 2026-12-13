import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { getMultiTenancyConfig, resolveTenantContext } from './tenant.middleware.js';
import {
  getInternalServiceSecret,
  getJwtPublicKey,
  getJwtSecret,
  isProductionEnv
} from '../infrastructure/config/secrets.config.js';
import { safeCompare, verifyGatewayContext } from './gateway-signature.js';

export { safeCompare };

export interface ISsoSessionRevocationChecker {
  isRevoked(sessionId: string): Promise<boolean>;
}

export type JwksKeyResolver = (kid?: string) => Promise<string | undefined>;

let globalSessionRevocationChecker: ISsoSessionRevocationChecker | null = null;
let globalJwksKeyResolver: JwksKeyResolver | null = null;

export function registerSessionRevocationChecker(checker: ISsoSessionRevocationChecker | null): void {
  globalSessionRevocationChecker = checker;
}

export function registerJwksKeyResolver(resolver: JwksKeyResolver | null): void {
  globalJwksKeyResolver = resolver;
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: string;
  tenantId: string;
  tenantSlug?: string;
  authMethod?: string;
  federatedProvider?: string;
  sessionId?: string;
  audience?: string;
  scope?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

function getSafeInternalSecret(): string {
  try {
    return getInternalServiceSecret();
  } catch {
    return '';
  }
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const internalSecret = getSafeInternalSecret();
    const providedSecret = req.header('x-internal-secret');
    const gatewaySignature = req.header('x-gateway-signature');
    const gatewayTimestamp = req.header('x-gateway-timestamp');
    const gatewayNonce = req.header('x-gateway-nonce');
    const mtConfig = getMultiTenancyConfig();

    const userIdHeader = req.header('x-user-id');
    const hasGatewayHmacHeaders = Boolean(gatewaySignature || gatewayTimestamp || gatewayNonce);

    if (hasGatewayHmacHeaders) {
      const tenantHeaderVal = mtConfig.enabled
        ? ((req.header(mtConfig.tenantHeader) || mtConfig.defaultTenantId) as string)
        : mtConfig.defaultTenantId;
      const hmacResult = await verifyGatewayContext({
        signature: gatewaySignature,
        timestamp: gatewayTimestamp,
        nonce: gatewayNonce,
        method: req.method,
        path: req.originalUrl || req.url || '/',
        userId: userIdHeader || undefined,
        userRole: req.header('x-user-role') || undefined,
        tenantId: tenantHeaderVal
      });

      if (!hmacResult.valid) {
        res.status(401).json({
          success: false,
          error: {
            code: 'GATEWAY_SIGNATURE_INVALID',
            message: hmacResult.reason || 'Invalid gateway HMAC signature'
          }
        });
        return;
      }

      if (userIdHeader) {
        req.user = {
          id: userIdHeader,
          email: (req.header('x-user-email') || '') as string,
          role: (req.header('x-user-role') || 'USER') as string,
          tenantId: tenantHeaderVal,
          tenantSlug: req.header(mtConfig.tenantSlugHeader) || undefined,
          authMethod: req.header('x-auth-method') || undefined,
          federatedProvider: req.header('x-federated-provider') || undefined,
          sessionId: req.header('x-session-id') || undefined
        };

        req.tenant = resolveTenantContext(req);
        if (req.context) {
          req.context.tenantId = tenantHeaderVal;
          req.context.tenantSlug = req.user.tenantSlug;
          req.context.tenantVerified = true;
          req.context.authMethod = req.user.authMethod;
        }
        next();
        return;
      }
    }

    const requireHmacInProd = isProductionEnv() && process.env.REQUIRE_GATEWAY_HMAC === 'true';
    if (!requireHmacInProd && userIdHeader && internalSecret && safeCompare(providedSecret, internalSecret)) {
      const tenantId = mtConfig.enabled
        ? ((req.header(mtConfig.tenantHeader) || mtConfig.defaultTenantId) as string)
        : mtConfig.defaultTenantId;

      req.user = {
        id: userIdHeader,
        email: (req.header('x-user-email') || '') as string,
        role: (req.header('x-user-role') || 'USER') as string,
        tenantId,
        tenantSlug: req.header(mtConfig.tenantSlugHeader) || undefined,
        authMethod: req.header('x-auth-method') || undefined,
        federatedProvider: req.header('x-federated-provider') || undefined,
        sessionId: req.header('x-session-id') || undefined
      };

      req.tenant = resolveTenantContext(req);
      if (req.context) {
        req.context.tenantId = tenantId;
        req.context.tenantSlug = req.user.tenantSlug;
        req.context.tenantVerified = true;
        req.context.authMethod = req.user.authMethod;
      }
      next();
      return;
    }

    const authHeader = req.header('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Missing or malformed Authorization header' }
      });
      return;
    }

    const token = authHeader.substring(7);
    let decoded: any;

    try {
      const complete = jwt.decode(token, { complete: true }) as any;
      if (!complete || !complete.header) {
        throw new Error('Malformed token structure');
      }
      const alg = complete.header.alg;
      const kid = complete.header.kid as string | undefined;

      const configuredAlg = process.env.JWT_ALGORITHM?.trim().toUpperCase();
      const expectedAlg = isProductionEnv()
        ? 'RS256'
        : configuredAlg || (getJwtPublicKey() || globalJwksKeyResolver ? 'RS256' : undefined);

      if (expectedAlg === 'RS256') {
        if (alg !== 'RS256') {
          res.status(401).json({
            success: false,
            error: { code: 'INVALID_TOKEN', message: `Token algorithm '${alg}' does not match pinned 'RS256'` }
          });
          return;
        }
        const pubKey = (globalJwksKeyResolver ? await globalJwksKeyResolver(kid) : undefined) || getJwtPublicKey();
        if (!pubKey) {
          throw new Error('RS256 public key is not configured');
        }
        decoded = jwt.verify(token, pubKey, { algorithms: ['RS256'] });
      } else if (expectedAlg === 'HS256') {
        if (alg !== 'HS256') {
          res.status(401).json({
            success: false,
            error: { code: 'INVALID_TOKEN', message: `Token algorithm '${alg}' does not match pinned 'HS256'` }
          });
          return;
        }
        decoded = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
      } else if (!expectedAlg) {
        if (alg === 'RS256') {
          const pubKey = (globalJwksKeyResolver ? await globalJwksKeyResolver(kid) : undefined) || getJwtPublicKey();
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
        throw new Error(`Unsupported token algorithm configured: ${expectedAlg}`);
      }
    } catch {
      res.status(401).json({
        success: false,
        error: { code: 'INVALID_TOKEN', message: 'Provided JWT token is expired or invalid' }
      });
      return;
    }

    if (decoded.fgp) {
      const clientFgp = req.header('x-device-fingerprint');
      if (!clientFgp || clientFgp.trim() === '') {
        res.status(401).json({
          success: false,
          error: {
            code: 'UNAUTHORIZED',
            message: 'Session hijacking detected: device fingerprint required'
          }
        });
        return;
      }

      const hashedClientFgp = crypto.createHash('sha256').update(clientFgp).digest('hex');
      if (!safeCompare(decoded.fgp, clientFgp) && !safeCompare(decoded.fgp, hashedClientFgp)) {
        res.status(401).json({
          success: false,
          error: {
            code: 'UNAUTHORIZED',
            message: 'Session hijacking detected: device fingerprint mismatch'
          }
        });
        return;
      }
    }

    const tokenTenantId = mtConfig.enabled
      ? (decoded.tenantId || decoded.tid || mtConfig.defaultTenantId)
      : mtConfig.defaultTenantId;

    const headerTenantId = req.header(mtConfig.tenantHeader)?.trim();
    if (mtConfig.enabled && headerTenantId && headerTenantId !== tokenTenantId) {
      res.status(403).json({
        success: false,
        error: {
          code: 'TENANT_MISMATCH',
          message: 'Requested tenant header does not match authenticated JWT tenant'
        }
      });
      return;
    }

    const sessionRepo =
      (req.app?.locals?.ssoSessionRepo as ISsoSessionRevocationChecker | undefined) ||
      globalSessionRevocationChecker ||
      undefined;
    if (decoded.sid && sessionRepo) {
      const revoked = await sessionRepo.isRevoked(String(decoded.sid));
      if (revoked) {
        res.status(401).json({
          success: false,
          error: {
            code: 'SESSION_REVOKED',
            message: 'SSO session has been logged out or revoked'
          }
        });
        return;
      }
    }

    req.user = {
      id: decoded.sub || decoded.id,
      email: decoded.email,
      role: decoded.role || 'USER',
      tenantId: tokenTenantId,
      tenantSlug: decoded.tenantSlug,
      authMethod: decoded.authMethod || 'LOCAL',
      federatedProvider: decoded.provider,
      sessionId: decoded.sid,
      audience: decoded.aud,
      scope: decoded.scope
    };

    req.tenant = resolveTenantContext(req);
    if (req.context) {
      req.context.tenantId = tokenTenantId;
      req.context.tenantSlug = decoded.tenantSlug;
      req.context.tenantVerified = true;
      req.context.authMethod = req.user.authMethod;
    }

    next();
  } catch (err) {
    next(err);
  }
}

export function requireRole(allowedRoles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Authentication required' }
      });
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Insufficient permissions for this resource' }
      });
      return;
    }

    next();
  };
}

export function requireInternalOrRole(allowedRoles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const internalSecret = getSafeInternalSecret();
    const providedSecret = req.header('x-internal-secret');

    if (providedSecret && internalSecret && safeCompare(providedSecret, internalSecret)) {
      return next();
    }

    if (!req.user) {
      res.status(401).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Authentication required' }
      });
      return;
    }

    if (allowedRoles.includes(req.user.role)) {
      return next();
    }

    res.status(403).json({
      success: false,
      error: { code: 'FORBIDDEN', message: 'Insufficient permissions: requires internal secret or administrative role' }
    });
  };
}
