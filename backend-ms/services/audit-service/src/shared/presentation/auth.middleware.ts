import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { getMultiTenancyConfig, resolveTenantContext } from './tenant.middleware.js';

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: string;
  tenantId: string;
  tenantSlug?: string;
  authMethod?: string;
  federatedProvider?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

export function safeCompare(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const isProduction = process.env.NODE_ENV === 'production';
  const defaultInternalSecret = 'dev-internal-service-secret-token-32-chars';
  const defaultJwtSecret = 'dev-jwt-super-secret-key-for-iam-service-32-chars';

  const internalSecret = process.env.INTERNAL_SERVICE_SECRET || (isProduction ? '' : defaultInternalSecret);
  const providedSecret = req.header('x-internal-secret');
  const mtConfig = getMultiTenancyConfig();

  // Accept forwarded gateway identity headers ONLY if authenticated with the shared internal secret
  if (req.header('x-user-id') && safeCompare(providedSecret, internalSecret)) {
    const tenantId = mtConfig.enabled
      ? ((req.header(mtConfig.tenantHeader) || mtConfig.defaultTenantId) as string)
      : mtConfig.defaultTenantId;

    req.user = {
      id: req.header('x-user-id') as string,
      email: (req.header('x-user-email') || '') as string,
      role: (req.header('x-user-role') || 'USER') as string,
      tenantId,
      tenantSlug: req.header(mtConfig.tenantSlugHeader) || undefined,
      authMethod: req.header('x-auth-method') || undefined,
      federatedProvider: req.header('x-federated-provider') || undefined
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
  const secret = process.env.JWT_SECRET || (isProduction ? '' : defaultJwtSecret);

  try {
    const complete = jwt.decode(token, { complete: true }) as any;
    if (!complete || !complete.header) {
      throw new Error('Malformed token structure');
    }
    const alg = complete.header.alg;
    const expectedAlg = process.env.JWT_ALGORITHM || (process.env.JWT_PUBLIC_KEY || process.env.IAM_JWT_PUBLIC_KEY ? 'RS256' : 'HS256');

    let decoded: any;
    if (expectedAlg === 'RS256') {
      if (alg !== 'RS256') {
        res.status(401).json({
          success: false,
          error: { code: 'INVALID_TOKEN', message: `Token algorithm '${alg}' does not match pinned 'RS256'` }
        });
        return;
      }
      const pubKey = (process.env.JWT_PUBLIC_KEY || process.env.IAM_JWT_PUBLIC_KEY)?.replace(/\\n/g, '\n');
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
      decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
    } else {
      throw new Error(`Unsupported token algorithm configured: ${expectedAlg}`);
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

    req.user = {
      id: decoded.sub || decoded.id,
      email: decoded.email,
      role: decoded.role || 'USER',
      tenantId: tokenTenantId,
      tenantSlug: decoded.tenantSlug,
      authMethod: decoded.authMethod || 'LOCAL',
      federatedProvider: decoded.provider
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
    res.status(401).json({
      success: false,
      error: { code: 'INVALID_TOKEN', message: 'Provided JWT token is expired or invalid' }
    });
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
