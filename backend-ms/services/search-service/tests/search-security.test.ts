import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Duplex } from 'node:stream';
import jwt from 'jsonwebtoken';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { SearchDocument } from '../src/domain/entities/search-document.entity.js';
import { ISearchRepository, ListSearchDocumentsOptions } from '../src/domain/repositories/search-repository.interface.js';
import { UserRegisteredSearchProjectionHandler } from '../src/presentation/events/user-registered-projection.handler.js';
import { OrderCreatedSearchProjectionHandler } from '../src/presentation/events/order-created-projection.handler.js';
import { IndexDocumentUseCase } from '../src/application/use-cases/search.use-cases.js';
import { verifyGrpcAuth } from '../src/grpc/search.grpc-server.js';
import { domainIntegrationEventSchema } from '../src/shared/infrastructure/messaging/rabbitmq.service.js';

class InMemoryStrictSearchRepo implements ISearchRepository {
  public documents: SearchDocument[] = [];

  async findById(id: string, tenantId?: string): Promise<SearchDocument | null> {
    const tid = tenantId || 'default';
    return this.documents.find(d => d.id === id && d.tenantId === tid) || null;
  }

  async index(doc: SearchDocument): Promise<void> {
    const existing = this.documents.findIndex(d => d.id === doc.id && d.tenantId === doc.tenantId);
    if (existing >= 0) {
      this.documents[existing] = doc;
    } else {
      this.documents.push(doc);
    }
  }

  async search(query: string, type?: string, tenantId?: string): Promise<SearchDocument[]> {
    const tid = tenantId || 'default';
    const q = query.toLowerCase();
    return this.documents.filter(d => {
      const matchTenant = d.tenantId === tid;
      const matchText = d.title.toLowerCase().includes(q) || (d.description || '').toLowerCase().includes(q);
      const matchType = !type || d.documentType.toUpperCase() === type.toUpperCase();
      return matchTenant && matchText && matchType;
    });
  }

  async listAll(options: ListSearchDocumentsOptions = {}): Promise<{ documents: SearchDocument[]; total: number }> {
    let filtered = [...this.documents];
    if (options.tenantId) {
      filtered = filtered.filter(d => d.tenantId === options.tenantId);
    }
    if (options.type) {
      filtered = filtered.filter(d => d.documentType.toUpperCase() === options.type!.toUpperCase());
    }
    if (options.search) {
      const s = options.search.toLowerCase();
      filtered = filtered.filter(
        d => d.title.toLowerCase().includes(s) || (d.description || '').toLowerCase().includes(s) || d.id.toLowerCase().includes(s)
      );
    }
    return { documents: filtered, total: filtered.length };
  }

  async remove(id: string, tenantId?: string): Promise<boolean> {
    const tid = tenantId || 'default';
    const idx = this.documents.findIndex(d => d.id === id && d.tenantId === tid);
    if (idx >= 0) {
      this.documents.splice(idx, 1);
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

function createToken(role = 'USER', tenantId = 'tenant-alpha'): string {
  const secret = process.env.JWT_SECRET || 'dev-jwt-super-secret-key-for-iam-service-32-chars';
  return jwt.sign(
    { sub: 'usr-alice-1', role, tenantId, email: 'alice@alpha.io' },
    secret,
    { expiresIn: '1h' }
  );
}

test('Search Service Hardening & Remediation Verification (SEC-01, SEC-02, SEC-05, SEC-06, SEC-10)', async (t) => {
  const repo = new InMemoryStrictSearchRepo();
  const { app, indexUseCase } = createApp(repo);

  // Seed sample documents
  await repo.index(SearchDocument.create('doc-alpha-1', {
    tenantId: 'tenant-alpha',
    documentType: 'POLICY',
    title: 'Tenant Alpha Secret Strategy',
    description: 'Alpha confidential master plan'
  }));
  await repo.index(SearchDocument.create('doc-beta-1', {
    tenantId: 'tenant-beta',
    documentType: 'POLICY',
    title: 'Tenant Beta Confidential Blueprint',
    description: 'Beta engineering specs'
  }));
  await repo.index(SearchDocument.create('doc-default-1', {
    tenantId: 'default',
    documentType: 'SYSTEM',
    title: 'Platform Default Guidelines',
    description: 'Platform wide docs'
  }));

  const alphaToken = createToken('USER', 'tenant-alpha');
  const betaToken = createToken('USER', 'tenant-beta');

  await t.test('SEC-01: Anonymous search request rejected with 401 Unauthorized', async () => {
    const res = await makeHttpRequest(app, 'GET', '/api/v1/search?q=secret');
    assert.strictEqual(res.status, 401);
  });

  await t.test('SEC-01 & SEC-02: Authenticated search strictly isolated by tenant (no leakage of other tenant or default)', async () => {
    const resAlpha = await makeHttpRequest(app, 'GET', '/api/v1/search?q=Blueprint', undefined, {
      Authorization: `Bearer ${alphaToken}`
    });
    assert.strictEqual(resAlpha.status, 200);
    // Alpha should see 0 hits for Beta's blueprint
    assert.strictEqual(resAlpha.body.data.length, 0);

    const resAlphaStrategy = await makeHttpRequest(app, 'GET', '/api/v1/search?q=Secret', undefined, {
      Authorization: `Bearer ${alphaToken}`
    });
    assert.strictEqual(resAlphaStrategy.status, 200);
    assert.strictEqual(resAlphaStrategy.body.data.length, 1);
    assert.strictEqual(resAlphaStrategy.body.data[0].id, 'doc-alpha-1');

    // Verify Beta search
    const resBeta = await makeHttpRequest(app, 'GET', '/api/v1/search?q=Blueprint', undefined, {
      Authorization: `Bearer ${betaToken}`
    });
    assert.strictEqual(resBeta.status, 200);
    assert.strictEqual(resBeta.body.data.length, 1);
    assert.strictEqual(resBeta.body.data[0].id, 'doc-beta-1');
  });

  await t.test('SEC-10: Search query exceeding 100 characters rejected with 400 Bad Request', async () => {
    const longQuery = 'x'.repeat(101);
    const res = await makeHttpRequest(app, 'GET', `/api/v1/search?q=${longQuery}`, undefined, {
      Authorization: `Bearer ${alphaToken}`
    });
    assert.strictEqual(res.status, 400);
  });

  await t.test('SEC-01: Event projections index with event.tenantId', async () => {
    const userHandler = new UserRegisteredSearchProjectionHandler(indexUseCase);
    await userHandler.handle({
      id: 'evt-1',
      eventName: 'iam.user_registered',
      aggregateId: 'usr-100',
      occurredAt: new Date().toISOString(),
      payload: {
        userId: 'usr-100',
        name: 'Charlie Brown',
        email: 'charlie@gamma.io',
        role: 'USER'
      },
      version: 1,
      tenantId: 'tenant-gamma'
    });

    const doc = await repo.findById('usr-100', 'tenant-gamma');
    assert.ok(doc, 'User projection must be stored under tenant-gamma');
    assert.strictEqual(doc?.tenantId, 'tenant-gamma');

    const orderHandler = new OrderCreatedSearchProjectionHandler(indexUseCase);
    await orderHandler.handle({
      id: 'evt-2',
      eventName: 'orders.order_created',
      aggregateId: 'ord-200',
      occurredAt: new Date().toISOString(),
      payload: {
        orderId: 'ord-200',
        userId: 'usr-100',
        totalAmount: 99.99,
        currency: 'USD'
      },
      version: 1,
      tenantId: 'tenant-gamma'
    });

    const orderDoc = await repo.findById('ord-200', 'tenant-gamma');
    assert.ok(orderDoc, 'Order projection must be stored under tenant-gamma');
    assert.strictEqual(orderDoc?.tenantId, 'tenant-gamma');
  });

  await t.test('SEC-05: gRPC authentication validation rejects unauthenticated invocations', () => {
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET || 'dev-internal-service-secret-token-32-chars';
    
    // Unauthenticated call
    const unauthCall = { metadata: { get: () => [] } };
    assert.strictEqual(verifyGrpcAuth(unauthCall), false);

    // Call with invalid secret
    const badSecretCall = { metadata: { get: (k: string) => k === 'x-internal-secret' ? ['wrong-secret'] : [] } };
    assert.strictEqual(verifyGrpcAuth(badSecretCall), false);

    // Call with valid secret in metadata
    const validSecretCall = { metadata: { get: (k: string) => k === 'x-internal-secret' ? [internalSecret] : [] } };
    assert.strictEqual(verifyGrpcAuth(validSecretCall), true);

    // Call with valid Bearer token
    const token = createToken('ADMIN', 'tenant-alpha');
    const validTokenCall = { metadata: { get: (k: string) => k === 'authorization' ? [`Bearer ${token}`] : [] } };
    assert.strictEqual(verifyGrpcAuth(validTokenCall), true);
  });

  await t.test('SEC-06: Domain event envelope schema validation validates structure', () => {
    const validEvent = {
      id: 'evt-valid-1',
      eventName: 'iam.user_registered',
      aggregateId: 'usr-1',
      payload: { email: 'test@example.com' },
      tenantId: 'tenant-test'
    };
    const validResult = domainIntegrationEventSchema.safeParse(validEvent);
    assert.strictEqual(validResult.success, true);

    const invalidEvent = {
      id: '',
      eventName: 'unknown'
      // missing aggregateId and payload
    };
    const invalidResult = domainIntegrationEventSchema.safeParse(invalidEvent);
    assert.strictEqual(invalidResult.success, false);
  });
});
