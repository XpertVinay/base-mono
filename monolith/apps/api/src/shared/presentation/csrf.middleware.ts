import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { securityConfig } from '../../config/security.js';
import { env } from '../../config/env.js';
import { ForbiddenError } from './error-handler.middleware.js';

/**
 * Zero-dependency RFC 6265 compliant cookie parser.
 */
export function parseCookies(cookieHeader?: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;

  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

/**
 * Generates an HMAC-SHA256 signed CSRF token and optionally sets the csrf_token cookie.
 * Token structure: <random_32_bytes_hex>.<hmac_signature>
 */
export function generateCsrfToken(res?: Response): string {
  const salt = crypto.randomBytes(32).toString('hex');
  const hmac = crypto
    .createHmac('sha256', securityConfig.jwt.secret)
    .update(salt)
    .digest('hex');
  const token = `${salt}.${hmac}`;

  if (res) {
    res.cookie('csrf_token', token, {
      path: '/',
      sameSite: 'lax',
      httpOnly: false,
      secure: env.NODE_ENV === 'production'
    });
  }

  return token;
}

/**
 * Timing-safe Double-Submit Cookie and HMAC validation.
 */
export function validateCsrfToken(headerToken: string, cookieToken: string): boolean {
  if (!headerToken || !cookieToken) {
    return false;
  }

  // 1. Timing-safe comparison of header and cookie tokens (Double-Submit verification)
  const headerBuf = Buffer.from(headerToken, 'utf-8');
  const cookieBuf = Buffer.from(cookieToken, 'utf-8');

  if (headerBuf.length !== cookieBuf.length) {
    return false;
  }

  if (!crypto.timingSafeEqual(headerBuf, cookieBuf)) {
    return false;
  }

  // 2. Cryptographic HMAC validation against securityConfig.jwt.secret
  const parts = cookieToken.split('.');
  if (parts.length !== 2) {
    return false;
  }

  const [salt, hmac] = parts;
  if (!salt || !hmac) {
    return false;
  }

  const expectedHmac = crypto
    .createHmac('sha256', securityConfig.jwt.secret)
    .update(salt)
    .digest('hex');

  const hmacBuf = Buffer.from(hmac, 'utf-8');
  const expectedBuf = Buffer.from(expectedHmac, 'utf-8');

  if (hmacBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(hmacBuf, expectedBuf);
}

/**
 * Double-Submit Cookie CSRF Protection Middleware.
 *
 * Requirements:
 * - Safe methods (GET, HEAD, OPTIONS) bypass validation.
 * - STRICT REQUIREMENT: If req.headers.authorization starts with 'Bearer ', CSRF check MUST be 100% bypassed immediately.
 * - If request carries auth cookies ('auth_token' or 'accessToken') and method is state-changing (POST, PUT, PATCH, DELETE):
 *   - Requires matching X-CSRF-Token header and csrf_token cookie.
 *   - Validates HMAC signature against securityConfig.jwt.secret.
 *   - If missing or invalid, returns HTTP 403 Forbidden with ForbiddenError.
 */
export function csrfProtection(req: Request, _res: Response, next: NextFunction): void {
  // 1. Safe HTTP methods bypass validation
  const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
  if (safeMethods.has(req.method.toUpperCase())) {
    return next();
  }

  // 2. STRICT REQUIREMENT: If req.headers.authorization starts with 'Bearer ', CSRF check MUST be 100% bypassed immediately
  const authHeader = req.headers.authorization;
  if (authHeader && (authHeader.startsWith('Bearer ') || /^Bearer\s+/i.test(authHeader))) {
    return next();
  }

  // 3. Check for ambient authentication cookies
  const cookies = parseCookies(req.headers.cookie);
  const hasAuthCookie = Boolean(cookies['auth_token'] || cookies['accessToken']);

  // If request carries auth cookies and method is state-changing (POST, PUT, PATCH, DELETE)
  if (hasAuthCookie) {
    const stateChangingMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
    if (stateChangingMethods.has(req.method.toUpperCase())) {
      const rawHeader = req.headers['x-csrf-token'] || req.headers['x-xsrf-token'];
      const csrfHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
      const csrfCookie = cookies['csrf_token'] || cookies['XSRF-TOKEN'];

      if (!csrfHeader || !csrfCookie || !validateCsrfToken(csrfHeader, csrfCookie)) {
        return next(new ForbiddenError('CSRF token missing or invalid'));
      }
    }
  }

  return next();
}

/**
 * REST Endpoint handler delivering CSRF tokens to clients.
 * Sets the csrf_token cookie and returns JSON envelope with { success: true, data: { csrfToken: ... } }.
 */
export function csrfTokenHandler(_req: Request, res: Response): void {
  const token = generateCsrfToken(res);
  res.status(200).json({
    success: true,
    data: {
      csrfToken: token
    }
  });
}
