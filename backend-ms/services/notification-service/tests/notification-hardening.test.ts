import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Duplex } from 'node:stream';
import jwt from 'jsonwebtoken';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { Notification } from '../src/domain/entities/notification.entity.js';
import { INotificationRepository, ListNotificationsOptions } from '../src/domain/repositories/notification-repository.interface.js';
import { verifyGrpcAuth } from '../src/grpc/notification.grpc-server.js';
import { domainIntegrationEventSchema } from '../src/shared/infrastructure/messaging/rabbitmq.service.js';

class InMemoryStrictNotificationRepo implements INotificationRepository {
  public notifications: Notification[] = [];

  async findById(id: string, tenantId?: string): Promise<Notification | null> {
    const tid = tenantId || 'default';
    return this.notifications.find(n => n.id === id && n.tenantId === tid) || null;
  }

  async listRecent(limit: number = 50, tenantId?: string): Promise<Notification[]> {
    const tid = tenantId || 'default';
    return this.notifications.filter(n => n.tenantId === tid).slice(0, limit);
  }

  async findAll(tenantId?: string, options: ListNotificationsOptions = {}): Promise<{ notifications: Notification[]; total: number }> {
    const tid = tenantId || 'default';
    let filtered = this.notifications.filter(n => n.tenantId === tid);
    if (options.status) {
      filtered = filtered.filter(n => n.status === options.status);
    }
    return { notifications: filtered, total: filtered.length };
  }

  async save(notification: Notification): Promise<void> {
    this.notifications.push(notification);
  }

  async update(notification: Notification): Promise<void> {
    const idx = this.notifications.findIndex(n => n.id === notification.id && n.tenantId === notification.tenantId);
    if (idx >= 0) {
      this.notifications[idx] = notification;
    }
  }

  async delete(id: string, tenantId?: string): Promise<boolean> {
    const tid = tenantId || 'default';
    const idx = this.notifications.findIndex(n => n.id === id && n.tenantId === tid);
    if (idx >= 0) {
      this.notifications.splice(idx, 1);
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

function createToken(role = 'USER', tenantId = 'tenant-alpha', email = 'alice@alpha.io'): string {
  const secret = process.env.JWT_SECRET || 'dev-jwt-super-secret-key-for-iam-service-32-chars';
  return jwt.sign(
    { sub: 'usr-alice-1', role, tenantId, email },
    secret,
    { expiresIn: '1h' }
  );
}

test('Notification Service Hardening & Vulnerability Remediation (SEC-02, SEC-05, SEC-06, SEC-09)', async (t) => {
  const repo = new InMemoryStrictNotificationRepo();
  const { app } = createApp(repo);

  const userAlphaToken = createToken('USER', 'tenant-alpha', 'alice@alpha.io');
  const adminAlphaToken = createToken('ADMIN', 'tenant-alpha', 'admin@alpha.io');

  await t.test('SEC-09: Standard user passing tenantId has it ignored and bound to req.user.tenantId', async () => {
    const res = await makeHttpRequest(
      app,
      'POST',
      '/api/v1/notifications',
      {
        recipient: 'alice@alpha.io',
        channel: 'EMAIL',
        subject: 'Security Alert',
        body: 'Testing notification isolation',
        tenantId: 'tenant-victim-spoofed' // Attempted tenant parameter injection
      },
      {
        Authorization: `Bearer ${userAlphaToken}`
      }
    );

    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.status, true);
    // Must be stored under tenant-alpha, NOT tenant-victim-spoofed
    const stored = repo.notifications.find(n => n.recipient === 'alice@alpha.io');
    assert.ok(stored, 'Notification should be saved');
    assert.strictEqual(stored?.tenantId, 'tenant-alpha');
  });

  await t.test('SEC-09: Privileged admin user can specify tenantId if provided', async () => {
    const res = await makeHttpRequest(
      app,
      'POST',
      '/api/v1/notifications',
      {
        recipient: 'system@gamma.io',
        channel: 'EMAIL',
        subject: 'Admin Broadcast',
        body: 'Multi-tenant dispatch',
        tenantId: 'tenant-gamma'
      },
      {
        Authorization: `Bearer ${adminAlphaToken}`
      }
    );

    assert.strictEqual(res.status, 201);
    const stored = repo.notifications.find(n => n.recipient === 'system@gamma.io');
    assert.ok(stored, 'Notification should be saved');
    assert.strictEqual(stored?.tenantId, 'tenant-gamma');
  });

  await t.test('SEC-02: Cross-tenant isolation prevents accessing other tenant notifications', async () => {
    const userBetaToken = createToken('USER', 'tenant-beta', 'bob@beta.io');
    const res = await makeHttpRequest(app, 'GET', '/api/v1/notifications', undefined, {
      Authorization: `Bearer ${userBetaToken}`
    });
    // Beta user should get 403 (USER role cannot access backoffice notification list)
    assert.strictEqual(res.status, 403);

    const adminBetaToken = createToken('ADMIN', 'tenant-beta', 'admin@beta.io');
    const adminRes = await makeHttpRequest(app, 'GET', '/api/v1/notifications', undefined, {
      Authorization: `Bearer ${adminBetaToken}`
    });
    assert.strictEqual(adminRes.status, 200);
    // No Alpha or Gamma notifications should be returned
    assert.strictEqual(adminRes.body.data.length, 0);
  });

  await t.test('SEC-05: gRPC authentication rejects unauthenticated invocations', () => {
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET || 'dev-internal-service-secret-token-32-chars';
    assert.strictEqual(verifyGrpcAuth({ metadata: { get: () => [] } }), false);
    assert.strictEqual(verifyGrpcAuth({ metadata: { get: (k: string) => k === 'x-internal-secret' ? ['wrong'] : [] } }), false);
    assert.strictEqual(verifyGrpcAuth({ metadata: { get: (k: string) => k === 'x-internal-secret' ? [internalSecret] : [] } }), true);
  });

  await t.test('SEC-06: RabbitMQ domain event schema validation', () => {
    const valid = domainIntegrationEventSchema.safeParse({
      id: 'evt-notif-1',
      eventName: 'notification.dispatched',
      aggregateId: 'notif-1',
      payload: { status: 'SENT' }
    });
    assert.strictEqual(valid.success, true);

    const invalid = domainIntegrationEventSchema.safeParse({ id: 999 });
    assert.strictEqual(invalid.success, false);
  });
});
