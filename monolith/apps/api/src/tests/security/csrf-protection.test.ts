import { describe, it, expect, beforeAll } from 'vitest';
import request from './in-process-request.js';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app.js';
import { securityConfig } from '../../config/security.js';
import {
  generateCsrfToken,
  validateCsrfToken,
  parseCookies,
  csrfProtection
} from '../../shared/presentation/csrf.middleware.js';

describe('CSRF Protection & Double-Submit Cookie Hardening', () => {
  let app: any;
  let authToken: string;

  beforeAll(() => {
    app = createApp();

    // Standard authenticated test user
    const testUser = {
      id: 'usr-csrf-test-99',
      email: 'csrf-tester@monolith.local',
      role: 'USER',
      tenantId: '11111111-1111-1111-1111-111111111111'
    };

    authToken = jwt.sign(testUser, securityConfig.jwt.secret, { expiresIn: '1h' });
  });

  describe('Unit Verification: CSRF Cryptographic Utilities', () => {
    it('generateCsrfToken generates a valid salt and HMAC-SHA256 signature', () => {
      const token = generateCsrfToken();
      expect(typeof token).toBe('string');
      const parts = token.split('.');
      expect(parts.length).toBe(2);
      expect(parts[0]?.length).toBe(64); // 32 bytes hex
      expect(parts[1]?.length).toBe(64); // sha256 hex
      expect(validateCsrfToken(token, token)).toBe(true);
    });

    it('validateCsrfToken rejects tampered or mismatched tokens', () => {
      const genuineToken = generateCsrfToken();
      const parts = genuineToken.split('.');
      const tamperedToken = `${parts[0]}.0000000000000000000000000000000000000000000000000000000000000000`;

      expect(validateCsrfToken(genuineToken, tamperedToken)).toBe(false);
      expect(validateCsrfToken('different-header-token', genuineToken)).toBe(false);
      expect(validateCsrfToken('', genuineToken)).toBe(false);
      expect(validateCsrfToken(genuineToken, '')).toBe(false);
    });

    it('parseCookies correctly extracts cookie key-values with url decoding', () => {
      const parsed = parseCookies('auth_token=abc123xyz; csrf_token=salt.hmac%3D; other=val%20space');
      expect(parsed['auth_token']).toBe('abc123xyz');
      expect(parsed['csrf_token']).toBe('salt.hmac=');
      expect(parsed['other']).toBe('val space');
      expect(parseCookies(undefined)).toEqual({});
    });

    it('csrfProtection middleware permits safe methods (GET, HEAD, OPTIONS) without tokens', () => {
      for (const method of ['GET', 'HEAD', 'OPTIONS']) {
        const req: any = { method, headers: { cookie: 'auth_token=valid-cookie' } };
        let called = false;
        let nextErr: any;
        csrfProtection(req, {} as any, (err?: any) => {
          called = true;
          nextErr = err;
        });
        expect(called).toBe(true);
        expect(nextErr).toBeUndefined();
      }
    });

    it('csrfProtection middleware permits Authorization: Bearer requests unconditionally (100% bypass)', () => {
      const req: any = {
        method: 'POST',
        headers: {
          authorization: 'Bearer sample-token-jwt',
          cookie: 'auth_token=cookie-present-too'
        }
      };
      let called = false;
      let nextErr: any;
      csrfProtection(req, {} as any, (err?: any) => {
        called = true;
        nextErr = err;
      });
      expect(called).toBe(true);
      expect(nextErr).toBeUndefined();
    });

    it('csrfProtection middleware rejects cookie-auth POST with missing CSRF token', () => {
      const req: any = {
        method: 'POST',
        headers: {
          cookie: 'auth_token=valid-jwt-token'
        }
      };
      let nextErr: any;
      csrfProtection(req, {} as any, (err?: any) => {
        nextErr = err;
      });
      expect(nextErr).toBeDefined();
      expect(nextErr.statusCode).toBe(403);
      expect(nextErr.code).toBe('FORBIDDEN');
      expect(nextErr.message).toBe('CSRF token missing or invalid');
    });

    it('csrfProtection middleware rejects cookie-auth POST with invalid or mismatched CSRF token', () => {
      const req: any = {
        method: 'POST',
        headers: {
          cookie: 'auth_token=valid-jwt-token; csrf_token=invalid.token',
          'x-csrf-token': 'invalid.token'
        }
      };
      let nextErr: any;
      csrfProtection(req, {} as any, (err?: any) => {
        nextErr = err;
      });
      expect(nextErr).toBeDefined();
      expect(nextErr.statusCode).toBe(403);
      expect(nextErr.code).toBe('FORBIDDEN');
    });

    it('csrfProtection middleware accepts cookie-auth POST with matching valid CSRF token', () => {
      const token = generateCsrfToken();
      const req: any = {
        method: 'POST',
        headers: {
          cookie: `auth_token=valid-jwt-token; csrf_token=${token}`,
          'x-csrf-token': token
        }
      };
      let called = false;
      let nextErr: any;
      csrfProtection(req, {} as any, (err?: any) => {
        called = true;
        nextErr = err;
      });
      expect(called).toBe(true);
      expect(nextErr).toBeUndefined();
    });
  });

  describe('Integration Verification: 7 Mandatory CSRF Hardening Tests', () => {
    // Test 1: Reject state-changing request with cookie authentication when X-CSRF-Token is missing -> 403 Forbidden
    it('Test 1: Reject state-changing request (POST) with cookie authentication when X-CSRF-Token is missing -> 403 Forbidden', async () => {
      const res = await request(app)
        .post('/api/notifications')
        .set('Cookie', `auth_token=${authToken}`)
        .send({
          channel: 'EMAIL',
          recipient: 'test@monolith.local',
          subject: 'CSRF Verification',
          body: 'Hello World',
          dryRun: true
        });

      expect(res.status).toBe(403);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe('FORBIDDEN');
      expect(res.body.error.message).toBe('CSRF token missing or invalid');
    });

    // Test 2: Reject state-changing request with cookie auth when X-CSRF-Token is invalid/mismatched -> 403 Forbidden
    it('Test 2: Reject state-changing request with cookie auth when X-CSRF-Token is invalid/mismatched -> 403 Forbidden', async () => {
      // 2a: Fake / invalid signature
      const fakeToken = '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef.badsignature';
      const resFake = await request(app)
        .post('/api/notifications')
        .set('Cookie', `auth_token=${authToken}; csrf_token=${fakeToken}`)
        .set('X-CSRF-Token', fakeToken)
        .send({
          channel: 'EMAIL',
          recipient: 'test@monolith.local',
          subject: 'CSRF Verification',
          body: 'Hello World',
          dryRun: true
        });

      expect(resFake.status).toBe(403);
      expect(resFake.body.success).toBe(false);
      expect(resFake.body.error.code).toBe('FORBIDDEN');

      // 2b: Header and cookie mismatch
      const genuineToken = generateCsrfToken();
      const resMismatch = await request(app)
        .post('/api/notifications')
        .set('Cookie', `auth_token=${authToken}; csrf_token=${genuineToken}`)
        .set('X-CSRF-Token', 'mismatched-header-token')
        .send({
          channel: 'EMAIL',
          recipient: 'test@monolith.local',
          subject: 'CSRF Verification',
          body: 'Hello World',
          dryRun: true
        });

      expect(resMismatch.status).toBe(403);
      expect(resMismatch.body.success).toBe(false);
      expect(resMismatch.body.error.code).toBe('FORBIDDEN');
    });

    // Test 3: Accept state-changing request with cookie auth when valid X-CSRF-Token and matching cookie are provided -> 200/201
    it('Test 3: Accept state-changing request with cookie auth when valid X-CSRF-Token and matching cookie are provided -> 200/201', async () => {
      const csrfToken = generateCsrfToken();

      const resPost = await request(app)
        .post('/api/notifications')
        .set('Cookie', `auth_token=${authToken}; csrf_token=${csrfToken}`)
        .set('X-CSRF-Token', csrfToken)
        .send({
          channel: 'EMAIL',
          recipient: 'test@monolith.local',
          subject: 'CSRF Verification',
          body: 'Hello World',
          dryRun: true
        });

      expect(resPost.status).toBe(201);
      expect(resPost.body.success).toBe(true);

      // Verify DELETE state-changing method as well
      const resDelete = await request(app)
        .delete('/api/notifications/dry-run/outbox')
        .set('Cookie', `auth_token=${authToken}; csrf_token=${csrfToken}`)
        .set('X-CSRF-Token', csrfToken);

      expect(resDelete.status).toBe(200);
      expect(resDelete.body.success).toBe(true);
    });

    // Test 4: Accept safe requests (GET) with cookie auth without CSRF token -> 200
    it('Test 4: Accept safe requests (GET) with cookie auth without CSRF token -> 200', async () => {
      const res = await request(app)
        .get('/api/notifications/config')
        .set('Cookie', `auth_token=${authToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    // Test 5: Accept state-changing request with Authorization: Bearer <token> without CSRF token (100% Bearer exemption) -> 200/201
    it('Test 5: Accept state-changing request with Authorization: Bearer <token> without CSRF token (100% Bearer exemption) -> 200/201', async () => {
      const res = await request(app)
        .post('/api/notifications')
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          channel: 'EMAIL',
          recipient: 'test@monolith.local',
          subject: 'CSRF Verification',
          body: 'Hello World',
          dryRun: true
        });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
    });

    // Test 6: Bearer token takes precedence over cookies without CSRF token -> 200/201
    it('Test 6: Bearer token takes precedence over cookies without CSRF token -> 200/201', async () => {
      const res = await request(app)
        .post('/api/notifications')
        .set('Authorization', `Bearer ${authToken}`)
        .set('Cookie', `auth_token=${authToken}`) // Cookie present but no CSRF token provided
        .send({
          channel: 'EMAIL',
          recipient: 'test@monolith.local',
          subject: 'CSRF Verification',
          body: 'Hello World',
          dryRun: true
        });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
    });

    // Test 7: Verify GET /api/csrf-token sets csrf_token cookie and returns token in response body
    it('Test 7: Verify GET /api/csrf-token sets csrf_token cookie and returns token in response body', async () => {
      const res = await request(app).get('/api/csrf-token');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toBeDefined();
      expect(typeof res.body.data.csrfToken).toBe('string');

      const token = res.body.data.csrfToken;
      expect(token.split('.').length).toBe(2);

      // Validate Set-Cookie header contains csrf_token
      const setCookie = res.headers['set-cookie'];
      expect(setCookie).toBeDefined();
      const cookieHeader = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie);
      expect(cookieHeader).toContain('csrf_token=');
      expect(cookieHeader).toContain('Path=/');
      expect(cookieHeader).toContain('SameSite=Lax');

      // Verify token in cookie matches response body token
      expect(cookieHeader).toContain(token);

      // Also verify alias /api/iam/csrf-token
      const iamRes = await request(app).get('/api/iam/csrf-token');
      expect(iamRes.status).toBe(200);
      expect(iamRes.body.success).toBe(true);
      expect(iamRes.body.data.csrfToken).toBeDefined();
    });
  });
});
