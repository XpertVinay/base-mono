import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { CircuitBreakerRegistry } from '../src/infrastructure/proxy/circuit-breaker.js';
import { HttpUpstreamProxyManager } from '../src/infrastructure/proxy/http-upstream-proxy.js';
import { GrpcGatewayClientManager } from '../src/grpc/grpc-gateway.client.js';

test('CircuitBreakerRegistry trips on consecutive 5xx/transport failures and guards HALF_OPEN single-flight probes', async () => {
  const registry = new CircuitBreakerRegistry<'orders'>(['orders'], {
    threshold: 3,
    cooldownMs: 40,
    maxHalfOpenInFlight: 1
  });

  // Fail 3 times -> CLOSED -> OPEN
  for (let i = 0; i < 3; i++) {
    const { isHalfOpenProbe } = registry.beforeRequest('orders');
    assert.equal(isHalfOpenProbe, false);
    registry.recordFailure('orders', isHalfOpenProbe);
  }
  assert.equal(registry.getStatus('orders')?.status, 'OPEN');

  // While OPEN, beforeRequest rejects immediately
  assert.throws(() => registry.beforeRequest('orders'), (err: any) => err?.isCircuitBreakerOpen === true);

  // Wait past cooldown -> HALF_OPEN single probe allowed, 2nd concurrent probe rejected
  await new Promise((r) => setTimeout(r, 60));
  const probe = registry.beforeRequest('orders');
  assert.equal(probe.isHalfOpenProbe, true);
  assert.equal(registry.getStatus('orders')?.status, 'HALF_OPEN');

  assert.throws(() => registry.beforeRequest('orders'), (err: any) => err?.isCircuitBreakerOpen === true);

  // Probe fails -> immediately back to OPEN
  registry.recordFailure('orders', probe.isHalfOpenProbe);
  assert.equal(registry.getStatus('orders')?.status, 'OPEN');

  // Wait past cooldown again and succeed -> back to CLOSED
  await new Promise((r) => setTimeout(r, 60));
  const probe2 = registry.beforeRequest('orders');
  assert.equal(probe2.isHalfOpenProbe, true);
  registry.recordSuccess('orders');
  assert.equal(registry.getStatus('orders')?.status, 'CLOSED');
  assert.equal(registry.getStatus('orders')?.failures, 0);
});

test('GrpcGatewayClientManager trips circuit breaker on HTTP >= 500 Dispatch responses too', async () => {
  const mgr = new GrpcGatewayClientManager();
  // Replace internal client with deterministic mock returning 503 statusCode over gRPC Dispatch
  (mgr as any).clients.set('orders', {
    Dispatch: (_req: any, _md: any, _opts: any, cb: Function) => {
      cb(null, {
        statusCode: 503,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ status: false, message: 'Service degraded' }))
      });
    }
  });

  const req = { method: 'GET', path: '/api/v1/orders', headers: {}, body: Buffer.alloc(0), clientIp: '127.0.0.1', correlationId: 'c1' };

  for (let i = 0; i < 5; i++) {
    const res = await mgr.dispatch('orders', req);
    assert.equal(res.statusCode, 503);
  }

  assert.equal(mgr.getCircuitBreakerStatus('orders')?.status, 'OPEN');
  await assert.rejects(() => mgr.dispatch('orders', req), (err: any) => err?.isCircuitBreakerOpen === true);
});

test('API Gateway defaults to http2 upstream transport and enforces SSO revocation check', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  process.env.JWT_PUBLIC_KEY = publicKey;
  process.env.JWT_PRIVATE_KEY = privateKey;
  process.env.JWT_ALGORITHM = 'RS256';

  const forwardedCalls: Array<{ key: string; path: string; headers: Record<string, string> }> = [];
  const mockHttpProxy = new HttpUpstreamProxyManager();
  mockHttpProxy.dispatch = async (key, req) => {
    forwardedCalls.push({ key, path: req.path, headers: req.headers });
    return {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ status: true, data: { ok: true } }), 'utf8')
    };
  };

  const revokedSids = new Set<string>(['revoked-sid-1']);
  const { app, upstreamTransport } = createApp({
    httpProxyManager: mockHttpProxy,
    isSessionRevoked: async (sid) => revokedSids.has(sid)
  });
  assert.equal(upstreamTransport, 'http2');

  const activeToken = jwt.sign(
    { sub: 'u1', email: 'u1@example.com', role: 'ADMIN', tenantId: 'tenant-a', sid: 'active-sid-1' },
    privateKey,
    { algorithm: 'RS256', expiresIn: '1h' }
  );
  const revokedToken = jwt.sign(
    { sub: 'u1', email: 'u1@example.com', role: 'ADMIN', tenantId: 'tenant-a', sid: 'revoked-sid-1' },
    privateKey,
    { algorithm: 'RS256', expiresIn: '1h' }
  );

  // Use mock Duplex invocation helper via Express router handler
  const http = await import('node:http');
  const { Duplex } = await import('node:stream');
  const runReq = (token: string, urlPath: string) =>
    new Promise<{ status: number; body: any; headers: Record<string, any> }>((resolve) => {
      const sock = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } }) as any;
      sock.remoteAddress = '127.0.0.1';
      const req = new http.IncomingMessage(sock);
      req.method = 'GET';
      req.url = urlPath;
      req.headers = { authorization: `Bearer ${token}`, 'x-tenant-id': 'tenant-a' };
      const res = new http.ServerResponse(req);
      const chunks: Buffer[] = [];
      const origWrite = res.write.bind(res);
      const origEnd = res.end.bind(res);
      res.write = ((c: any, ...a: any[]) => {
        if (c && typeof c !== 'function') chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        return origWrite(c, ...a);
      }) as any;
      res.end = ((c?: any, ...a: any[]) => {
        if (c && typeof c !== 'function') chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const raw = Buffer.concat(chunks).toString('utf8');
        const sep = raw.indexOf('\r\n\r\n');
        const bodyPart = sep >= 0 && raw.startsWith('HTTP/') ? raw.slice(sep + 4) : raw;
        let parsed: any = bodyPart;
        try { parsed = JSON.parse(bodyPart); } catch { /* raw */ }
        resolve({ status: res.statusCode, body: parsed, headers: res.getHeaders() });
        return origEnd(c, ...a);
      }) as any;
      (app as any)(req, res);
      req.push(null);
    });

  const okRes = await runReq(activeToken, '/api/v1/orders');
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers['x-gateway-upstream'], 'order-service:http2');
  assert.equal(forwardedCalls.length, 1);
  assert.ok(forwardedCalls[0].headers['x-gateway-signature']?.startsWith('sha256='));

  const revokedRes = await runReq(revokedToken, '/api/v1/orders');
  assert.equal(revokedRes.status, 401);
  assert.equal(revokedRes.body?.error?.code, 'SESSION_REVOKED');
});
