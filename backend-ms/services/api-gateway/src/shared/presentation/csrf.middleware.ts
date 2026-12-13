import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { getCsrfSecret as resolveCsrfSecret } from '../infrastructure/config/secrets.config.js';

/**
 * Retrieves the cryptographic secret used for signing and verifying CSRF tokens.
 */
export function getCsrfSecret(): string {
  return resolveCsrfSecret();
}

/**
 * Parses raw Cookie header string into key-value pairs without external dependencies.
 */
export function parseCookies(cookieHeader?: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  const items = cookieHeader.split(';');
  for (const item of items) {
    const equalIdx = item.indexOf('=');
    if (equalIdx > -1) {
      const key = item.substring(0, equalIdx).trim();
      const val = item.substring(equalIdx + 1).trim();
      if (key) {
        try {
          cookies[key] = decodeURIComponent(val);
        } catch {
          cookies[key] = val;
        }
      }
    }
  }
  return cookies;
}

/**
 * Generates an HMAC SHA-256 Double-Submit CSRF token in `<randomValue32Hex>.<hmacSignatureHex>` format.
 */
export function generateCsrfToken(): string {
  const secret = getCsrfSecret();
  const randomValue = crypto.randomBytes(32).toString('hex');
  const signature = crypto.createHmac('sha256', secret).update(randomValue).digest('hex');
  return `${randomValue}.${signature}`;
}

/**
 * Performs timing-safe comparison of two strings.
 */
export function safeCompare(a?: string | null, b?: string | null): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Validates a CSRF token:
 * 1. Checks that headerToken matches cookieToken in constant time.
 * 2. Parses token format into <salt>.<sig>.
 * 3. Verifies HMAC-SHA256 signature against salt and secret in constant time.
 */
export function verifyCsrfToken(cookieToken?: string, headerToken?: string): boolean {
  if (!cookieToken || !headerToken) return false;
  if (typeof cookieToken !== 'string' || typeof headerToken !== 'string') return false;

  // Verify header token equals cookie token using timing-safe comparison
  if (!safeCompare(headerToken, cookieToken)) {
    return false;
  }

  // Check token format <salt>.<sig>
  const parts = cookieToken.split('.');
  if (parts.length !== 2) {
    return false;
  }
  const [salt, sig] = parts;
  if (!salt || !sig) {
    return false;
  }

  // Verify HMAC signature matches salt
  const secret = getCsrfSecret();
  const expectedSig = crypto.createHmac('sha256', secret).update(salt).digest('hex');
  if (!safeCompare(sig, expectedSig)) {
    return false;
  }

  return true;
}

/**
 * Endpoint handler to issue a new CSRF token.
 * Sets `csrf_token` cookie and returns token in response payload.
 */
export function handleCsrfTokenEndpoint(_req: Request, res: Response): void {
  const token = generateCsrfToken();
  res.cookie('csrf_token', token, {
    path: '/',
    sameSite: 'lax',
    httpOnly: false,
    secure: process.env.NODE_ENV === 'production'
  });
  res.status(200).json({
    success: true,
    statusCode: 200,
    message: 'CSRF token issued successfully',
    data: {
      csrfToken: token
    }
  });
}

/**
 * Perimeter CSRF protection middleware for API Gateway.
 * - Safe HTTP methods (GET, HEAD, OPTIONS) are exempt.
 * - Stateless Bearer-authenticated requests are strictly exempt.
 * - Unauthenticated requests are exempt.
 * - Cookie-authenticated requests on state-changing methods (POST, PUT, PATCH, DELETE)
 *   MUST provide a valid matching CSRF token in both cookie and header.
 */
export function csrfProtectionMiddleware(req: Request, res: Response, next: NextFunction): void {
  // Safe methods bypass
  const safeMethods = ['GET', 'HEAD', 'OPTIONS'];
  if (safeMethods.includes(req.method.toUpperCase())) {
    return next();
  }

  // Strict Bearer exemption & unauthenticated bypass
  // If not cookie-authenticated, bypass CSRF checks
  const isCookieAuthenticated = Boolean((req as any).isCookieAuthenticated);
  if (!isCookieAuthenticated) {
    return next();
  }

  // Cookie-authenticated state-changing request: validate CSRF token
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies['csrf_token']?.trim();
  const rawHeaderToken = req.header('x-csrf-token') || req.header('csrf-token');
  const headerToken = typeof rawHeaderToken === 'string' ? rawHeaderToken.trim() : undefined;

  if (!cookieToken || !headerToken) {
    res.status(403).json({
      error: 'CSRF_TOKEN_INVALID',
      message: 'CSRF token missing or invalid'
    });
    return;
  }

  if (!verifyCsrfToken(cookieToken, headerToken)) {
    res.status(403).json({
      error: 'CSRF_TOKEN_INVALID',
      message: 'CSRF token missing or invalid'
    });
    return;
  }

  next();
}
