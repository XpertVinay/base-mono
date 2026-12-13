import crypto from 'crypto';
import { getGatewayHmacSecret } from '../infrastructure/config/secrets.config.js';
import { redisClient } from '../infrastructure/cache/redis-client.js';

export interface GatewaySignaturePayload {
  method: string;
  path: string;
  userId?: string;
  userRole?: string;
  tenantId?: string;
  timestamp?: number;
  nonce?: string;
  secret?: string;
}

export interface GatewaySignatureHeaders {
  'x-gateway-signature': string;
  'x-gateway-timestamp': string;
  'x-gateway-nonce': string;
}

const DEFAULT_MAX_AGE_MS = 60_000;
const MAX_NONCE_CACHE_SIZE = 50_000;
const seenNonces = new Map<string, number>();

const nonceSweepTimer = setInterval(() => {
  const now = Date.now();
  for (const [nonce, expiresAt] of seenNonces.entries()) {
    if (now > expiresAt) {
      seenNonces.delete(nonce);
    }
  }
}, 30_000);
nonceSweepTimer.unref();

export type NonceReplayChecker = (nonce: string, ttlSeconds: number) => Promise<boolean>;
let externalNonceReplayChecker: NonceReplayChecker | null = null;

export function registerNonceReplayChecker(checker: NonceReplayChecker | null): void {
  externalNonceReplayChecker = checker;
}

export function clearGatewayNonceCache(): void {
  seenNonces.clear();
}

export function safeCompare(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function normalizeSignedPath(rawPath?: string): string {
  const p = (rawPath || '/').split('?')[0] || '/';
  return p.startsWith('/') ? p : `/${p}`;
}

export function buildCanonicalGatewayPayload(params: {
  timestamp: string;
  nonce: string;
  method: string;
  path: string;
  userId?: string;
  userRole?: string;
  tenantId?: string;
}): string {
  return [
    params.timestamp,
    params.nonce,
    (params.method || 'GET').toUpperCase(),
    normalizeSignedPath(params.path),
    params.userId || '',
    params.userRole || '',
    params.tenantId || ''
  ].join('|');
}

export function signGatewayContext(input: GatewaySignaturePayload): GatewaySignatureHeaders {
  const secret = input.secret || getGatewayHmacSecret();
  const timestamp = String(input.timestamp ?? Date.now());
  const nonce = input.nonce || crypto.randomUUID();
  const canonical = buildCanonicalGatewayPayload({
    timestamp,
    nonce,
    method: input.method,
    path: input.path,
    userId: input.userId,
    userRole: input.userRole,
    tenantId: input.tenantId
  });
  const digest = crypto.createHmac('sha256', secret).update(canonical).digest('hex');

  return {
    'x-gateway-signature': `sha256=${digest}`,
    'x-gateway-timestamp': timestamp,
    'x-gateway-nonce': nonce
  };
}

function recordLocalNonce(nonce: string, ttlMs: number): boolean {
  const now = Date.now();
  const existingExp = seenNonces.get(nonce);
  if (existingExp !== undefined && existingExp > now) {
    return false;
  }
  if (seenNonces.size >= MAX_NONCE_CACHE_SIZE) {
    for (const [k, exp] of seenNonces.entries()) {
      if (now > exp) seenNonces.delete(k);
    }
    while (seenNonces.size >= MAX_NONCE_CACHE_SIZE) {
      const oldest = seenNonces.keys().next().value;
      if (oldest === undefined) break;
      seenNonces.delete(oldest);
    }
  }
  seenNonces.set(nonce, now + ttlMs);
  return true;
}

export function verifyGatewaySignatureComponents(params: {
  signature?: string;
  timestamp?: string;
  nonce?: string;
  method: string;
  path: string;
  userId?: string;
  userRole?: string;
  tenantId?: string;
  secret?: string;
  maxAgeMs?: number;
  skipNonceRecord?: boolean;
}): { valid: boolean; reason?: string; maxAgeMs: number } {
  const maxAgeMs =
    params.maxAgeMs ?? parseInt(process.env.GATEWAY_SIGNATURE_MAX_AGE_MS || String(DEFAULT_MAX_AGE_MS), 10);

  if (!params.signature || !params.timestamp || !params.nonce) {
    return { valid: false, reason: 'Missing gateway signature headers', maxAgeMs };
  }

  const tsNum = Number(params.timestamp);
  if (!Number.isFinite(tsNum)) {
    return { valid: false, reason: 'Malformed gateway signature timestamp', maxAgeMs };
  }

  const skew = Math.abs(Date.now() - tsNum);
  if (skew > maxAgeMs) {
    return { valid: false, reason: 'Gateway signature expired or clock skew exceeded', maxAgeMs };
  }

  if (params.nonce.length < 8 || params.nonce.length > 128) {
    return { valid: false, reason: 'Invalid gateway nonce', maxAgeMs };
  }

  let secret: string;
  try {
    secret = params.secret || getGatewayHmacSecret();
  } catch (err: any) {
    return { valid: false, reason: err?.message || 'Missing gateway HMAC secret', maxAgeMs };
  }

  const canonical = buildCanonicalGatewayPayload({
    timestamp: params.timestamp,
    nonce: params.nonce,
    method: params.method,
    path: params.path,
    userId: params.userId,
    userRole: params.userRole,
    tenantId: params.tenantId
  });
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(canonical).digest('hex')}`;

  if (!safeCompare(params.signature, expected)) {
    return { valid: false, reason: 'Gateway HMAC signature mismatch', maxAgeMs };
  }

  if (!params.skipNonceRecord && !recordLocalNonce(params.nonce, maxAgeMs)) {
    return { valid: false, reason: 'Gateway nonce replay detected', maxAgeMs };
  }

  return { valid: true, maxAgeMs };
}

export async function verifyGatewayContext(params: {
  signature?: string;
  timestamp?: string;
  nonce?: string;
  method: string;
  path: string;
  userId?: string;
  userRole?: string;
  tenantId?: string;
  secret?: string;
  maxAgeMs?: number;
}): Promise<{ valid: boolean; reason?: string }> {
  const useDistributedNonce = Boolean(externalNonceReplayChecker || redisClient.isEnabled());
  const res = verifyGatewaySignatureComponents({
    ...params,
    skipNonceRecord: useDistributedNonce
  });
  if (!res.valid) {
    return { valid: false, reason: res.reason };
  }
  if (params.nonce) {
    const ttlSeconds = Math.max(1, Math.ceil(res.maxAgeMs / 1000));
    if (externalNonceReplayChecker) {
      const accepted = await externalNonceReplayChecker(params.nonce, ttlSeconds);
      if (!accepted) {
        return { valid: false, reason: 'Gateway nonce replay detected' };
      }
    } else if (redisClient.isEnabled()) {
      const accepted = await redisClient.setNxEx(`gw:nonce:${params.nonce}`, '1', ttlSeconds);
      if (accepted === false) {
        return { valid: false, reason: 'Gateway nonce replay detected' };
      }
      if (accepted === null && !recordLocalNonce(params.nonce, res.maxAgeMs)) {
        return { valid: false, reason: 'Gateway nonce replay detected' };
      }
    }
  }
  return { valid: true };
}
