import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Duplex } from 'node:stream';
import jwt from 'jsonwebtoken';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { AuditLog } from '../src/domain/entities/audit-log.entity.js';
import { IAuditRepository, AuditQueryFilter } from '../src/domain/repositories/audit-repository.interface.js';
import { AuditEventRecorder } from '../src/presentation/events/audit-event-recorder.js';
import { RecordAuditLogUseCase } from '../src/application/use-cases/audit.use-cases.js';
import { redactSensitiveData } from '../src/presentation/http/audit.controller.js';
import { verifyGrpcAuth } from '../src/grpc/audit.grpc-server.js';
import { domainIntegrationEventSchema } from '../src/shared/infrastructure/messaging/rabbitmq.service.js';

class InMemoryStrictAuditRepo implements IAuditRepository {
  public logs: AuditLog[] = [];

  async save(log: AuditLog): Promise<void> {
    this.logs.push(log);
  }

  async findById(id: string, tenantId?: string): Promise<AuditLog | null> {
    const tid = tenantId || 'default';
    return this.logs.find(l => l.id === id && l.tenantId === tid) || null;
  }

  async query(filter: AuditQueryFilter): Promise<AuditLog[]> {
    return this.logs.filter(l => {
      if (filter.tenantId && l.tenantId !== filter.tenantId) return false;
      if (filter.actorId && l.actorId !== filter.actorId) return false;
      if (filter.resource && l.resource !== filter.resource) return false;
      if (filter.action && l.action !== filter.action) return false;
      if (filter.severity && l.severity !== filter.severity) return false;
      return true;
    });
  }

  async delete(id: string, tenantId?: string): Promise<boolean> {
    const tid = tenantId || 'default';
    const idx = this.logs.findIndex(l => l.id === id && l.tenantId === tid);
    if (idx >= 0) {
      this.logs.splice(idx, 1);
      return true;
    }
    return false;
  }
}

function makeHttpRequest(
  app: Express,
  method: string,
  urlPath: string,
  body?: any,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: Record<string, any>; body: any }> {
  return new Promise((resolve, reject) => {
    const socket = new Duplex({
      read() {},
      write(_chunk, _enc, cb) { cb(); }
    }) as any;
    socket.remoteAddress = '127.0.0.1';
    socket.encrypted = false;

    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = urlPath;

    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }

    const bodyStr = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined;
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
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return origWrite(chunk, ...args);
    }) as any;

    res.end = ((chunk?: any, ...args: any[]) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsedBody: any = null;
      const headerSep = raw.indexOf('\r\n\r\n');
      const bodyPart = headerSep >= 0 && raw.startsWith('HTTP/') ? raw.slice(headerSep + 4) : raw;
      try {
        parsedBody = bodyPart ? JSON.parse(bodyPart) : null;
      } catch {
        parsedBody = bodyPart;
      }
      resolve({
        status: res.statusCode,
        headers: res.getHeaders(),
        body: parsedBody
      });
      return origEnd(chunk, ...args);
    }) as any;

    (app as any).handle(req, res, (err: any) => { if (err) reject(err); });

    if (bodyStr !== undefined) {
      req.push(bodyStr);
    }
    req.push(null);
  });
}

function createToken(payload: { sub: string; email: string; role: string; tenantId: string }): string {
  const secret = process.env.JWT_SECRET || 'dev-jwt-super-secret-key-for-iam-service-32-chars';
  return jwt.sign(payload, secret, { expiresIn: '1h' });
}

test('Audit Service Hardening & Vulnerability Remediation (SEC-02, SEC-04, SEC-05, SEC-06, SEC-11)', async (t) => {
  const repo = new InMemoryStrictAuditRepo();
  const { app, recordUseCase } = createApp(repo);

  const userAlphaToken = createToken({ sub: 'usr-alice-1', email: 'alice@alpha.io', role: 'USER', tenantId: 'tenant-alpha' });
  const adminAlphaToken = createToken({ sub: 'admin-1', email: 'admin@alpha.io', role: 'ADMIN', tenantId: 'tenant-alpha' });
  const adminBetaToken = createToken({ sub: 'admin-2', email: 'admin@beta.io', role: 'ADMIN', tenantId: 'tenant-beta' });

  await t.test('SEC-04: Unauthenticated POST /api/v1/audit/logs is rejected with 401 Unauthorized', async () => {
    const res = await makeHttpRequest(app, 'POST', '/api/v1/audit/logs', {
      action: 'MALICIOUS_LOG',
      resource: 'IAMService',
      severity: 'CRITICAL'
    });
    assert.strictEqual(res.status, 401);
  });

  await t.test('SEC-04: Authenticated user cannot spoof actorId, actorEmail or tenantId via payload', async () => {
    const res = await makeHttpRequest(
      app,
      'POST',
      '/api/v1/audit/logs',
      {
        action: 'UPDATE_PROFILE',
        resource: 'IAMService',
        actorId: 'spoofed-admin-id',
        actorEmail: 'victim-admin@company.com',
        tenantId: 'tenant-beta', // Attempt to inject log into tenant-beta
        details: { field: 'name' }
      },
      {
        Authorization: `Bearer ${userAlphaToken}`
      }
    );

    assert.strictEqual(res.status, 201);
    const recordedLog = res.body.data;
    // Must be bound to authenticated session (alice / tenant-alpha), not spoofed fields
    assert.strictEqual(recordedLog.actorId, 'usr-alice-1');
    assert.strictEqual(recordedLog.actorEmail, 'alice@alpha.io');
    assert.strictEqual(recordedLog.tenantId, 'tenant-alpha');
  });

  await t.test('SEC-11: Sensitive keys (password, token, secret, authorization, creditCard) are redacted', async () => {
    const rawDetails = {
      user: 'alice',
      password: 'SuperSecretPassword123!',
      nested: {
        api_token: 'tok-secret-xyz',
        authHeader: 'Bearer token-123',
        authorization: 'Bearer super-token',
        creditCard: '4111-2222-3333-4444',
        safeParam: 'public_value'
      }
    };

    const redacted = redactSensitiveData(rawDetails);
    assert.strictEqual(redacted.password, '[REDACTED]');
    assert.strictEqual(redacted.nested.api_token, '[REDACTED]');
    assert.strictEqual(redacted.nested.authorization, '[REDACTED]');
    assert.strictEqual(redacted.nested.creditCard, '[REDACTED]');
    assert.strictEqual(redacted.nested.safeParam, 'public_value');

    // Also verify persistence via HTTP POST /logs
    const res = await makeHttpRequest(
      app,
      'POST',
      '/api/v1/audit/logs',
      {
        action: 'USER_AUTH_EVENT',
        resource: 'IAMService',
        details: rawDetails
      },
      {
        Authorization: `Bearer ${userAlphaToken}`
      }
    );

    assert.strictEqual(res.status, 201);
    const persisted = res.body.data.details;
    assert.strictEqual(persisted.password, '[REDACTED]');
    assert.strictEqual(persisted.nested.creditCard, '[REDACTED]');
    assert.strictEqual(persisted.nested.safeParam, 'public_value');
  });

  await t.test('SEC-04: Audit logs are strictly append-only (DELETE returns 405 Method Not Allowed)', async () => {
    const res = await makeHttpRequest(app, 'DELETE', '/api/v1/audit/logs/some-log-id', undefined, {
      Authorization: `Bearer ${adminAlphaToken}`
    });
    assert.strictEqual(res.status, 405);
    assert.strictEqual(res.body.status, false);

    const aliasRes = await makeHttpRequest(app, 'DELETE', '/api/v1/audit/backoffice/logs/some-log-id', undefined, {
      Authorization: `Bearer ${adminAlphaToken}`
    });
    assert.strictEqual(aliasRes.status, 405);
  });

  await t.test('SEC-02: Cross-tenant query isolation (no leakage of Tenant Alpha logs to Tenant Beta)', async () => {
    const resBeta = await makeHttpRequest(app, 'GET', '/api/v1/audit/logs', undefined, {
      Authorization: `Bearer ${adminBetaToken}`
    });
    assert.strictEqual(resBeta.status, 200);
    const betaLogs = resBeta.body.data;
    const hasAlpha = betaLogs.some((l: any) => l.tenantId === 'tenant-alpha');
    assert.strictEqual(hasAlpha, false, 'Beta query must not leak Alpha logs');
  });

  await t.test('SEC-05: gRPC authentication validation rejects unauthenticated calls', () => {
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET || 'dev-internal-service-secret-token-32-chars';
    assert.strictEqual(verifyGrpcAuth({ metadata: { get: () => [] } }), false);
    assert.strictEqual(verifyGrpcAuth({ metadata: { get: (k: string) => k === 'x-internal-secret' ? ['wrong'] : [] } }), false);
    assert.strictEqual(verifyGrpcAuth({ metadata: { get: (k: string) => k === 'x-internal-secret' ? [internalSecret] : [] } }), true);
  });

  await t.test('SEC-06: RabbitMQ consumer message envelope schema validation', () => {
    const valid = domainIntegrationEventSchema.safeParse({
      id: 'evt-audit-1',
      eventName: 'iam.login_success',
      aggregateId: 'usr-1',
      payload: { email: 'alice@test.com' }
    });
    assert.strictEqual(valid.success, true);

    const invalid = domainIntegrationEventSchema.safeParse({ id: '', eventName: '' });
    assert.strictEqual(invalid.success, false);
  });
});
