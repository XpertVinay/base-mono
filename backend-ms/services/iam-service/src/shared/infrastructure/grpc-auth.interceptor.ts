import * as grpc from '@grpc/grpc-js';
import jwt from 'jsonwebtoken';
import {
  getInternalServiceSecret,
  getJwtPublicKey,
  getJwtSecret,
  isProductionEnv
} from './config/secrets.config.js';
import { safeCompare, verifyGatewaySignatureComponents } from '../presentation/gateway-signature.js';

function getMetadataValue(call: any, key: string): string | undefined {
  const metaVal = call?.metadata?.get?.(key)?.[0];
  if (metaVal !== undefined && metaVal !== null) {
    return String(metaVal);
  }
  const reqHdr = call?.request?.headers?.[key];
  return reqHdr !== undefined && reqHdr !== null ? String(reqHdr) : undefined;
}

/**
 * Verifies gRPC invocation authenticity via:
 * 1) Signed gateway context (`x-gateway-signature` + timestamp + nonce),
 * 2) Shared internal service secret (`x-internal-secret` via constant-time compare), or
 * 3) Valid JWT Bearer token in `authorization` metadata (RS256 pinned in production).
 */
export function verifyGrpcAuth(call: any): boolean {
  const sig = getMetadataValue(call, 'x-gateway-signature');
  const ts = getMetadataValue(call, 'x-gateway-timestamp');
  const nonce = getMetadataValue(call, 'x-gateway-nonce');

  if (sig || ts || nonce) {
    const method = call?.request?.method || 'GRPC';
    const path = call?.request?.path || '/grpc';
    const userId = getMetadataValue(call, 'x-user-id');
    const userRole = getMetadataValue(call, 'x-user-role');
    const tenantId = getMetadataValue(call, 'x-tenant-id');
    const verified = verifyGatewaySignatureComponents({
      signature: sig,
      timestamp: ts,
      nonce,
      method,
      path,
      userId,
      userRole,
      tenantId
    });
    if (verified.valid) return true;
  }

  let internalSecret: string;
  try {
    internalSecret = getInternalServiceSecret();
  } catch {
    internalSecret = '';
  }
  const providedSecret = getMetadataValue(call, 'x-internal-secret');
  if (providedSecret && internalSecret && safeCompare(providedSecret, internalSecret)) {
    return true;
  }

  const authHeader = getMetadataValue(call, 'authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.substring(7).trim();
    try {
      const complete = jwt.decode(token, { complete: true }) as any;
      const alg = complete?.header?.alg;
      const expectedAlg = isProductionEnv()
        ? 'RS256'
        : process.env.JWT_ALGORITHM || (getJwtPublicKey() ? 'RS256' : 'HS256');

      if (expectedAlg === 'RS256') {
        if (alg !== 'RS256') return false;
        const pubKey = getJwtPublicKey();
        if (!pubKey) return false;
        jwt.verify(token, pubKey, { algorithms: ['RS256'] });
        return true;
      }

      if (expectedAlg === 'HS256' && !isProductionEnv()) {
        if (alg !== 'HS256') return false;
        jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  return false;
}

export interface GrpcAuthInterceptorOptions {
  publicMethods?: string[];
}

/**
 * Wraps a gRPC service handler map so every non-public RPC enforces metadata authentication.
 */
export function withGrpcAuth<T extends Record<string, (...args: any[]) => any>>(
  handlers: T,
  options: GrpcAuthInterceptorOptions = {}
): T {
  const publicSet = new Set(options.publicMethods || ['HealthCheck']);
  const wrapped: Record<string, (...args: any[]) => any> = {};

  for (const [methodName, handler] of Object.entries(handlers)) {
    if (typeof handler !== 'function' || publicSet.has(methodName)) {
      wrapped[methodName] = handler;
      continue;
    }

    wrapped[methodName] = (call: any, callback: any) => {
      if (!verifyGrpcAuth(call)) {
        return callback({
          code: grpc.status.UNAUTHENTICATED,
          message: `Unauthenticated gRPC call to ${methodName}: valid gateway signature, internal secret, or RS256 token required`
        });
      }
      return handler(call, callback);
    };
  }

  return wrapped as T;
}
