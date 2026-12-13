import crypto from 'crypto';

const FORBIDDEN_PROD_SECRETS = new Set([
  '',
  'dev-internal-service-secret-token-32-chars',
  'dev-jwt-super-secret-key-for-iam-service-32-chars',
  'dev-oidc-encryption-secret-key-32-chars',
  'dev-mcp-encryption-secret-key-32-chars',
  'dev-csrf-secret',
  'secret-salt'
]);

const DEV_DEFAULTS = {
  INTERNAL_SERVICE_SECRET: 'dev-internal-service-secret-token-32-chars',
  JWT_SECRET: 'dev-jwt-super-secret-key-for-iam-service-32-chars',
  CSRF_SECRET: 'dev-csrf-secret'
} as const;

export function isProductionEnv(): boolean {
  return process.env.NODE_ENV === 'production';
}

export function isPlaceholderSecret(value?: string | null): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  if (FORBIDDEN_PROD_SECRETS.has(trimmed)) return true;
  if (trimmed.startsWith('dev-') && trimmed.length <= 64) return true;
  return false;
}

export function getInternalServiceSecret(): string {
  const configured = process.env.INTERNAL_SERVICE_SECRET?.trim();
  if (isProductionEnv()) {
    if (!configured || isPlaceholderSecret(configured) || configured.length < 32) {
      throw new Error(
        'FATAL SECURITY CONFIG: INTERNAL_SERVICE_SECRET must be at least 32 non-placeholder characters in production'
      );
    }
    return configured;
  }
  return configured || DEV_DEFAULTS.INTERNAL_SERVICE_SECRET;
}

export function getGatewayHmacSecret(): string {
  const configured = (process.env.GATEWAY_HMAC_SECRET || process.env.INTERNAL_SERVICE_SECRET)?.trim();
  if (isProductionEnv()) {
    if (!configured || isPlaceholderSecret(configured) || configured.length < 32) {
      throw new Error(
        'FATAL SECURITY CONFIG: GATEWAY_HMAC_SECRET (or INTERNAL_SERVICE_SECRET) must be >= 32 non-placeholder chars in production'
      );
    }
    return configured;
  }
  return configured || DEV_DEFAULTS.INTERNAL_SERVICE_SECRET;
}

export function getJwtSecret(): string {
  const configured = process.env.JWT_SECRET?.trim();
  if (isProductionEnv()) {
    if (!configured || isPlaceholderSecret(configured) || configured.length < 32) {
      throw new Error('FATAL SECURITY CONFIG: JWT_SECRET must be >= 32 non-placeholder chars in production');
    }
    return configured;
  }
  return configured || DEV_DEFAULTS.JWT_SECRET;
}

export function getJwtPublicKey(): string | undefined {
  const raw = (process.env.JWT_PUBLIC_KEY || process.env.IAM_JWT_PUBLIC_KEY)?.trim();
  return raw ? raw.replace(/\\n/g, '\n') : undefined;
}

export function getJwtPrivateKey(): string | undefined {
  const raw = (process.env.JWT_PRIVATE_KEY || process.env.IAM_JWT_PRIVATE_KEY)?.trim();
  return raw ? raw.replace(/\\n/g, '\n') : undefined;
}

export function getCsrfSecret(): string {
  const configured = (process.env.CSRF_SECRET || process.env.JWT_SECRET)?.trim();
  if (isProductionEnv()) {
    if (!configured || isPlaceholderSecret(configured) || configured.length < 32) {
      throw new Error('FATAL SECURITY CONFIG: CSRF_SECRET must be >= 32 non-placeholder chars in production');
    }
    return configured;
  }
  return configured || DEV_DEFAULTS.CSRF_SECRET;
}

export function getEncryptionSecret(explicitSecret?: string): Buffer {
  const raw =
    explicitSecret?.trim() ||
    process.env.MCP_ENCRYPTION_KEY?.trim() ||
    process.env.OIDC_ENCRYPTION_KEY?.trim() ||
    process.env.DATA_ENCRYPTION_KEY?.trim() ||
    process.env.JWT_SECRET?.trim();

  if (!raw) {
    throw new Error('Missing encryption key: MCP_ENCRYPTION_KEY, OIDC_ENCRYPTION_KEY, or DATA_ENCRYPTION_KEY must be configured');
  }
  if (isProductionEnv() && (isPlaceholderSecret(raw) || raw.length < 32)) {
    throw new Error('FATAL SECURITY CONFIG: Encryption key must be >= 32 non-placeholder characters in production');
  }
  return crypto.createHash('sha256').update(raw).digest();
}

export interface SecretValidationOptions {
  serviceName: string;
  requireJwtPrivateKey?: boolean;
  requireJwtPublicKeyOrJwks?: boolean;
  encryptionEnvVars?: string[];
}

/**
 * Validates required production secrets at service boot so misconfigured containers fail fast.
 */
export function assertProductionSecrets(options: SecretValidationOptions): void {
  if (!isProductionEnv()) return;

  getInternalServiceSecret();
  getGatewayHmacSecret();

  const configuredAlg = process.env.JWT_ALGORITHM?.trim().toUpperCase();
  if (configuredAlg === 'HS256') {
    throw new Error(`FATAL SECURITY CONFIG (${options.serviceName}): HS256 JWT mode is prohibited in production; use RS256`);
  }

  if (options.requireJwtPrivateKey && !getJwtPrivateKey()) {
    throw new Error(`FATAL SECURITY CONFIG (${options.serviceName}): JWT_PRIVATE_KEY is required in production`);
  }

  if (options.requireJwtPublicKeyOrJwks && !getJwtPublicKey() && !process.env.IAM_JWKS_URL?.trim()) {
    throw new Error(
      `FATAL SECURITY CONFIG (${options.serviceName}): JWT_PUBLIC_KEY or IAM_JWKS_URL is required in production`
    );
  }

  for (const envName of options.encryptionEnvVars || []) {
    const val = process.env[envName]?.trim();
    if (!val || isPlaceholderSecret(val) || val.length < 32) {
      throw new Error(
        `FATAL SECURITY CONFIG (${options.serviceName}): ${envName} must be >= 32 non-placeholder characters in production`
      );
    }
  }
}
