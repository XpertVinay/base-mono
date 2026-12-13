import crypto from 'crypto';
import { logger } from '../../shared/infrastructure/logger.js';

export interface JwkKeyEntry {
  kty: string;
  use?: string;
  alg?: string;
  kid?: string;
  n?: string;
  e?: string;
}

export interface JwksDocument {
  keys: JwkKeyEntry[];
}

export interface JwksVerifierOptions {
  jwksUrl?: string;
  cacheTtlMs?: number;
  refreshCooldownMs?: number;
  timeoutMs?: number;
}

/**
 * Fetches, caches, and converts IAM's public JWKS keys into PEM format for local RS256 verification.
 */
export class JwksVerifier {
  private readonly jwksUrl?: string;
  private readonly cacheTtlMs: number;
  private readonly refreshCooldownMs: number;
  private readonly timeoutMs: number;
  private cachedPemByKid = new Map<string, string>();
  private defaultKid?: string;
  private lastRawJwks: JwksDocument | null = null;
  private cacheExpiresAt = 0;
  private lastRefreshAt = 0;
  private inFlightFetch: Promise<void> | null = null;

  constructor(options: JwksVerifierOptions = {}) {
    this.jwksUrl = options.jwksUrl?.trim() || process.env.IAM_JWKS_URL?.trim() || undefined;
    this.cacheTtlMs = options.cacheTtlMs ?? parseInt(process.env.JWKS_CACHE_TTL_MS || '300000', 10);
    this.refreshCooldownMs = options.refreshCooldownMs ?? 5000;
    this.timeoutMs = options.timeoutMs ?? 2500;
  }

  isConfigured(): boolean {
    return Boolean(this.jwksUrl);
  }

  private async refresh(force: boolean = false): Promise<void> {
    if (!this.jwksUrl) return;
    const now = Date.now();
    if (!force && now < this.cacheExpiresAt && this.cachedPemByKid.size > 0) {
      return;
    }
    if (force && now - this.lastRefreshAt < this.refreshCooldownMs && this.cachedPemByKid.size > 0) {
      return;
    }
    if (this.inFlightFetch) {
      return this.inFlightFetch;
    }

    this.inFlightFetch = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await fetch(this.jwksUrl!, {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: controller.signal
        });
        if (!res.ok) {
          throw new Error(`JWKS endpoint returned HTTP ${res.status}`);
        }
        const doc = (await res.json()) as JwksDocument;
        if (!doc || !Array.isArray(doc.keys)) {
          throw new Error('Malformed JWKS document');
        }

        const nextMap = new Map<string, string>();
        let firstKid: string | undefined;
        for (const jwk of doc.keys) {
          if (!jwk || jwk.kty !== 'RSA' || !jwk.n || !jwk.e) continue;
          const keyObj = crypto.createPublicKey({ key: jwk as any, format: 'jwk' });
          const pem = keyObj.export({ type: 'spki', format: 'pem' }).toString();
          const kid = jwk.kid || 'default';
          if (!firstKid) firstKid = kid;
          nextMap.set(kid, pem);
        }

        if (nextMap.size > 0) {
          this.cachedPemByKid = nextMap;
          this.defaultKid = firstKid;
          this.lastRawJwks = doc;
          this.cacheExpiresAt = Date.now() + this.cacheTtlMs;
          this.lastRefreshAt = Date.now();
        }
      } catch (err) {
        logger.warn('Failed to refresh JWKS from IAM service', {
          jwksUrl: this.jwksUrl,
          error: err instanceof Error ? err.message : String(err)
        });
      } finally {
        clearTimeout(timer);
        this.inFlightFetch = null;
      }
    })();

    return this.inFlightFetch;
  }

  async getPublicKeyForKid(kid?: string): Promise<string | undefined> {
    if (!this.jwksUrl) return undefined;
    await this.refresh(false);
    if (kid && this.cachedPemByKid.has(kid)) {
      return this.cachedPemByKid.get(kid);
    }
    if (kid) {
      await this.refresh(true);
      if (this.cachedPemByKid.has(kid)) {
        return this.cachedPemByKid.get(kid);
      }
    }
    return this.defaultKid ? this.cachedPemByKid.get(this.defaultKid) : undefined;
  }

  async getJwksDocument(): Promise<JwksDocument | null> {
    if (!this.jwksUrl) return null;
    await this.refresh(false);
    return this.lastRawJwks;
  }
}
