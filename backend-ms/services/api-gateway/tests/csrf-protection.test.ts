import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { Duplex } from 'node:stream';
import jwt from 'jsonwebtoken';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { ServiceKey, GRPC_SERVICE_DEFINITIONS } from '../src/grpc/grpc-gateway.client.js';
import { generateCsrfToken, getCsrfSecret } from '../src/shared/presentation/csrf.middleware.js';

function invokeGateway(
  app: Express,
  method: string,
  urlPath: string,
  options: { headers?: Record<string, string>; body?: any } = {}
): Promise<{ status: number; headers: Record<string, any>; json: any; text: string }> {
  return new Promise((resolve, reject) => {
    const socket = new Duplex({
      read() {},
      write(_chunk, _enc, cb) {
        cb();
      }
    }) as any;
    socket.remoteAddress = '127.0.0.1';
    socket.encrypted = false;

    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = urlPath;

    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.headers || {})) {
      normalizedHeaders[k.toLowerCase()] = v;
    }

    const bodyStr = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    if (bodyStr !== undefined) {
      normalizedHeaders['content-type'] = normalizedHeaders['content-type'] || 'application/json';
      normalizedHeaders['content-length'] = String(Buffer.byteLength(bodyStr));
    }
    req.headers = normalizedHeaders;

    const res = new http.ServerResponse(req);
    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = ((chunk: any, ...args: any[]) => {
      if (chunk && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return origWrite(chunk, ...args);
    }) as any;

    res.end = ((chunk?: any, ...args: any[]) => {
      if (chunk && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const headerSep = raw.indexOf('\r\n\r\n');
      const bodyPart = headerSep >= 0 && raw.startsWith('HTTP/') ? raw.slice(headerSep + 4) : raw;
      let parsedBody: any = null;
      try {
        parsedBody = bodyPart ? JSON.parse(bodyPart) : null;
      } catch {
        parsedBody = bodyPart;
      }

      resolve({
        status: res.statusCode,
        headers: res.getHeaders(),
        json: parsedBody,
        text: bodyPart
      });
      return origEnd(chunk, ...args);
    }) as any;

    res.on('error', reject);
    (app as any)(req, res);

    if (bodyStr !== undefined) {
      req.push(Buffer.from(bodyStr));
    }
    req.push(null);
  });
}

test('API Gateway CSRF Protection & Bearer Exemption Security Suite', async (t) => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  process.env.JWT_PUBLIC_KEY = publicKey;
  process.env.JWT_PRIVATE_KEY = privateKey;
  process.env.JWT_ALGORITHM = 'RS256';

  const userToken = jwt.sign(
    { sub: 'usr-1', email: 'user@example.com', role: 'USER', tenantId: 'default' },
    privateKey,
    { algorithm: 'RS256', expiresIn: '1h' }
  );

  const dispatchedRequests: Array<{ serviceKey: ServiceKey; path: string; method: string }> = [];

  const mockGrpcManager = {
    getTarget: (key: ServiceKey) => `localhost:5005${Object.keys(GRPC_SERVICE_DEFINITIONS).indexOf(key) + 1}`,
    getServiceMap: () => ({ iam: 'localhost:50051', orders: 'localhost:50056' }),
    dispatch: async (serviceKey: ServiceKey, dispatchReq: any, _metadata: Record<string, string>) => {
      dispatchedRequests.push({ serviceKey, path: dispatchReq.path, method: dispatchReq.method });
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(
          JSON.stringify({
            status: true,
            success: true,
            message: `Handled by mock ${serviceKey}`,
            data: { service: serviceKey, path: dispatchReq.path }
          }),
          'utf8'
        )
      };
    },
    verifyToken: async () => ({ valid: true, role: 'USER' }),
    closeAll: () => {}
  };

  const { app } = createApp({ grpcClientManager: mockGrpcManager as any });

  await t.test('1. GET /api/v1/csrf-token and /api/csrf-token issue valid CSRF token and set cookie', async () => {
    const res = await invokeGateway(app, 'GET', '/api/v1/csrf-token');
    assert.equal(res.status, 200);
    assert.equal(res.json?.success, true);
    assert.equal(res.json?.statusCode, 200);
    assert.equal(res.json?.message, 'CSRF token issued successfully');
    assert.ok(typeof res.json?.data?.csrfToken === 'string', 'CSRF token should be returned in data');

    const token = res.json.data.csrfToken;
    const parts = token.split('.');
    assert.equal(parts.length, 2, 'Token must contain salt and signature separated by dot');
    assert.equal(parts[0].length, 64, 'Salt must be 32 bytes hex (64 chars)');
    assert.equal(parts[1].length, 64, 'Signature must be SHA-256 HMAC hex (64 chars)');

    // Verify Set-Cookie header
    const setCookie = res.headers['set-cookie'];
    assert.ok(setCookie, 'Set-Cookie header should be present');
    const cookieStr = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie);
    assert.match(cookieStr, /csrf_token=[a-f0-9]{64}\.[a-f0-9]{64}/, 'Set-Cookie contains csrf_token');
    assert.match(cookieStr, /SameSite=Lax/i, 'Cookie should have SameSite=Lax');
    assert.match(cookieStr, /Path=\//i, 'Cookie should have Path=/');

    // Test alias endpoint /api/csrf-token
    const resAlias = await invokeGateway(app, 'GET', '/api/csrf-token');
    assert.equal(resAlias.status, 200);
    assert.equal(resAlias.json?.success, true);
    assert.ok(typeof resAlias.json?.data?.csrfToken === 'string');
  });

  await t.test('2. POST with Authorization: Bearer <token> and NO CSRF token succeeds (Bearer exemption)', async () => {
    dispatchedRequests.length = 0;
    const res = await invokeGateway(app, 'POST', '/api/v1/orders', {
      headers: {
        Authorization: `Bearer ${userToken}`
      },
      body: { item: 'widget', quantity: 2 }
    });

    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.json)}`);
    assert.equal(res.json?.success, true);
    assert.equal(dispatchedRequests.length, 1);
    assert.equal(dispatchedRequests[0].serviceKey, 'orders');
  });

  await t.test('3. PUT / PATCH / DELETE with Authorization: Bearer <token> and NO CSRF token succeed', async () => {
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      dispatchedRequests.length = 0;
      const res = await invokeGateway(app, method, '/api/v1/orders/ord-456', {
        headers: {
          Authorization: `Bearer ${userToken}`
        },
        body: method !== 'DELETE' ? { quantity: 5 } : undefined
      });

      assert.equal(res.status, 200, `${method} with Bearer should succeed: ${JSON.stringify(res.json)}`);
      assert.equal(res.json?.success, true);
      assert.equal(dispatchedRequests.length, 1);
    }
  });

  await t.test('4. POST with cookie auth (Cookie: auth_token=...) and NO X-CSRF-Token returns 403', async () => {
    const res = await invokeGateway(app, 'POST', '/api/v1/orders', {
      headers: {
        Cookie: `auth_token=${userToken}`
      },
      body: { item: 'gadget', quantity: 1 }
    });

    assert.equal(res.status, 403, 'Should reject with 403 Forbidden');
    assert.equal(res.json?.error, 'CSRF_TOKEN_INVALID');
    assert.equal(res.json?.message, 'CSRF token missing or invalid');
  });

  await t.test('5. POST with cookie auth and malformed/tampered X-CSRF-Token returns 403', async () => {
    const validToken = generateCsrfToken();
    const malformedTokens = [
      'invalid-token-without-dot',
      'abc.def',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.invalid_sig',
      `${validToken.split('.')[0]}.ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff`
    ];

    for (const badToken of malformedTokens) {
      const res = await invokeGateway(app, 'POST', '/api/v1/orders', {
        headers: {
          Cookie: `auth_token=${userToken}; csrf_token=${validToken}`,
          'X-CSRF-Token': badToken
        },
        body: { item: 'gadget', quantity: 1 }
      });

      assert.equal(res.status, 403, `Bad token '${badToken}' should be rejected with 403`);
      assert.equal(res.json?.error, 'CSRF_TOKEN_INVALID');
      assert.equal(res.json?.message, 'CSRF token missing or invalid');
    }
  });

  await t.test('6. POST with cookie auth and mismatched header vs cookie returns 403', async () => {
    const tokenA = generateCsrfToken();
    const tokenB = generateCsrfToken();

    assert.notEqual(tokenA, tokenB);

    const res = await invokeGateway(app, 'POST', '/api/v1/orders', {
      headers: {
        Cookie: `auth_token=${userToken}; csrf_token=${tokenA}`,
        'X-CSRF-Token': tokenB
      },
      body: { item: 'gadget', quantity: 1 }
    });

    assert.equal(res.status, 403, 'Mismatched tokens should be rejected with 403');
    assert.equal(res.json?.error, 'CSRF_TOKEN_INVALID');
  });

  await t.test('7. POST with cookie auth, valid csrf_token cookie, and matching X-CSRF-Token header succeeds (200)', async () => {
    dispatchedRequests.length = 0;
    const validToken = generateCsrfToken();

    const res = await invokeGateway(app, 'POST', '/api/v1/orders', {
      headers: {
        Cookie: `auth_token=${userToken}; csrf_token=${validToken}`,
        'X-CSRF-Token': validToken
      },
      body: { item: 'widget', quantity: 3 }
    });

    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.json)}`);
    assert.equal(res.json?.success, true);
    assert.equal(dispatchedRequests.length, 1);
    assert.equal(dispatchedRequests[0].serviceKey, 'orders');

    // Also verify accessToken cookie name and csrf-token (lowercase/alternate) header
    dispatchedRequests.length = 0;
    const resAccess = await invokeGateway(app, 'POST', '/api/v1/orders', {
      headers: {
        Cookie: `accessToken=${userToken}; csrf_token=${validToken}`,
        'csrf-token': validToken
      },
      body: { item: 'accessory', quantity: 1 }
    });

    assert.equal(resAccess.status, 200, `Expected 200 with accessToken cookie and csrf-token header`);
    assert.equal(resAccess.json?.success, true);
    assert.equal(dispatchedRequests.length, 1);
  });

  await t.test('8. Safe method GET with cookie auth and NO X-CSRF-Token succeeds', async () => {
    dispatchedRequests.length = 0;
    const res = await invokeGateway(app, 'GET', '/api/v1/orders', {
      headers: {
        Cookie: `auth_token=${userToken}`
      }
    });

    assert.equal(res.status, 200, `Safe GET method should succeed: ${JSON.stringify(res.json)}`);
    assert.equal(res.json?.success, true);
    assert.equal(dispatchedRequests.length, 1);
  });

  await t.test('9. Unauthenticated POST /api/v1/iam/login bypasses CSRF checks', async () => {
    dispatchedRequests.length = 0;
    const res = await invokeGateway(app, 'POST', '/api/v1/iam/login', {
      body: {
        email: 'public_user@example.com',
        password: 'Password123!'
      }
    });

    assert.equal(res.status, 200, `Unauthenticated login should bypass CSRF: ${JSON.stringify(res.json)}`);
    assert.equal(res.json?.success, true);
    assert.equal(dispatchedRequests.length, 1);
    assert.equal(dispatchedRequests[0].serviceKey, 'iam');
  });

  await t.test('10. Tampered HMAC signature with genuine salt is rejected with 403', async () => {
    const validToken = generateCsrfToken();
    const [salt] = validToken.split('.');
    const fakeSig = crypto.createHmac('sha256', 'wrong-secret').update(salt).digest('hex');
    const forgedToken = `${salt}.${fakeSig}`;

    const res = await invokeGateway(app, 'POST', '/api/v1/orders', {
      headers: {
        Cookie: `auth_token=${userToken}; csrf_token=${forgedToken}`,
        'X-CSRF-Token': forgedToken
      },
      body: { item: 'widget', quantity: 1 }
    });

    assert.equal(res.status, 403, 'Forged signature must be rejected with 403');
    assert.equal(res.json?.error, 'CSRF_TOKEN_INVALID');
  });
});
