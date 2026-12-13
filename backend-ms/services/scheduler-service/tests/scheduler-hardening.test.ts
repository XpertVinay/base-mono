import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Duplex } from 'node:stream';
import jwt from 'jsonwebtoken';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { Job } from '../src/domain/entities/job.entity.js';
import { ISchedulerRepository } from '../src/domain/repositories/scheduler-repository.interface.js';
import { isValidCronExpression } from '../src/presentation/http/scheduler.controller.js';
import { verifyGrpcAuth } from '../src/grpc/scheduler.grpc-server.js';
import { domainIntegrationEventSchema } from '../src/shared/infrastructure/messaging/rabbitmq.service.js';

class InMemoryStrictSchedulerRepo implements ISchedulerRepository {
  public jobs: Job[] = [];

  async findById(id: string, tenantId?: string): Promise<Job | null> {
    const tid = tenantId || 'default';
    return this.jobs.find(j => j.id === id && j.tenantId === tid) || null;
  }

  async findByName(name: string, tenantId?: string): Promise<Job | null> {
    const tid = tenantId || 'default';
    return this.jobs.find(j => j.name === name && j.tenantId === tid) || null;
  }

  async listAll(tenantId?: string): Promise<Job[]> {
    const tid = tenantId || 'default';
    return this.jobs.filter(j => j.tenantId === tid);
  }

  async save(job: Job): Promise<void> {
    this.jobs.push(job);
  }

  async update(job: Job): Promise<void> {
    const tid = job.tenantId || 'default';
    const idx = this.jobs.findIndex(j => j.id === job.id && j.tenantId === tid);
    if (idx >= 0) {
      this.jobs[idx] = job;
    }
  }

  async delete(id: string, tenantId?: string): Promise<boolean> {
    const tid = tenantId || 'default';
    const idx = this.jobs.findIndex(j => j.id === id && j.tenantId === tid);
    if (idx >= 0) {
      this.jobs.splice(idx, 1);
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

function createToken(role = 'ADMIN', tenantId = 'tenant-alpha'): string {
  const secret = process.env.JWT_SECRET || 'dev-jwt-super-secret-key-for-iam-service-32-chars';
  return jwt.sign(
    { sub: 'usr-admin-1', role, tenantId, email: 'admin@alpha.io' },
    secret,
    { expiresIn: '1h' }
  );
}

test('Scheduler Service Hardening & Vulnerability Remediation (SEC-02, SEC-03, SEC-05, SEC-06, SEC-08)', async (t) => {
  const repo = new InMemoryStrictSchedulerRepo();
  const { app } = createApp(repo);

  const adminAlphaToken = createToken('ADMIN', 'tenant-alpha');
  const adminBetaToken = createToken('ADMIN', 'tenant-beta');

  // Seed existing jobs
  await repo.save(Job.create({
    name: 'ALPHA_SYNC',
    cronExpression: '0 1 * * *',
    tenantId: 'tenant-alpha'
  }, 'job-alpha-1'));

  await repo.save(Job.create({
    name: 'BETA_BACKUP',
    cronExpression: '0 2 * * *',
    tenantId: 'tenant-beta'
  }, 'job-beta-1'));

  await t.test('SEC-08: isValidCronExpression validator accurately validates 5-part cron syntax and macros', () => {
    assert.strictEqual(isValidCronExpression('0 2 * * *'), true);
    assert.strictEqual(isValidCronExpression('*/15 * * * *'), true);
    assert.strictEqual(isValidCronExpression('30 4 1,15 * 1-5'), true);
    assert.strictEqual(isValidCronExpression('@daily'), true);
    assert.strictEqual(isValidCronExpression('@hourly'), true);

    // Invalid cron expressions
    assert.strictEqual(isValidCronExpression('not-a-cron'), false);
    assert.strictEqual(isValidCronExpression('* *'), false);
    assert.strictEqual(isValidCronExpression('* * * * * * *'), false);
    assert.strictEqual(isValidCronExpression('every 5 minutes'), false);
    assert.strictEqual(isValidCronExpression(''), false);
  });

  await t.test('SEC-08: POST /jobs rejects invalid cron expression with 400 Bad Request', async () => {
    const res = await makeHttpRequest(
      app,
      'POST',
      '/api/v1/scheduler/jobs',
      {
        name: 'MALFORMED_CRON_JOB',
        cronExpression: 'invalid-cron-string'
      },
      {
        Authorization: `Bearer ${adminAlphaToken}`
      }
    );

    assert.strictEqual(res.status, 400);
  });

  await t.test('SEC-08: PATCH /jobs/:id rejects invalid cron expression update with 400', async () => {
    const res = await makeHttpRequest(
      app,
      'PATCH',
      '/api/v1/scheduler/jobs/job-alpha-1',
      {
        cronExpression: 'bad * cron'
      },
      {
        Authorization: `Bearer ${adminAlphaToken}`
      }
    );

    assert.strictEqual(res.status, 400);
  });

  await t.test('SEC-03 & SEC-02: Tenant Beta cannot update or access Tenant Alpha job (Strict Tenant Constraint)', async () => {
    // 1. Beta cannot access Alpha job detail
    const getRes = await makeHttpRequest(app, 'GET', '/api/v1/scheduler/jobs/job-alpha-1', undefined, {
      Authorization: `Bearer ${adminBetaToken}`
    });
    assert.strictEqual(getRes.status, 404);

    // 2. Beta cannot update Alpha job
    const updateRes = await makeHttpRequest(
      app,
      'PATCH',
      '/api/v1/scheduler/jobs/job-alpha-1',
      { cronExpression: '0 5 * * *' },
      { Authorization: `Bearer ${adminBetaToken}` }
    );
    assert.strictEqual(updateRes.status, 404);

    // Verify Alpha job was untouched
    const check = await repo.findById('job-alpha-1', 'tenant-alpha');
    assert.strictEqual(check?.cronExpression, '0 1 * * *');
  });

  await t.test('SEC-02: GET /jobs strictly scopes to caller tenant without leaking jobs from other tenants', async () => {
    const listRes = await makeHttpRequest(app, 'GET', '/api/v1/scheduler/jobs', undefined, {
      Authorization: `Bearer ${adminAlphaToken}`
    });
    assert.strictEqual(listRes.status, 200);
    const jobs = listRes.body.data;
    assert.strictEqual(jobs.length, 1);
    assert.strictEqual(jobs[0].id, 'job-alpha-1');
  });

  await t.test('SEC-05: gRPC authentication rejects unauthenticated invocations', () => {
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET || 'dev-internal-service-secret-token-32-chars';
    assert.strictEqual(verifyGrpcAuth({ metadata: { get: () => [] } }), false);
    assert.strictEqual(verifyGrpcAuth({ metadata: { get: (k: string) => k === 'x-internal-secret' ? ['wrong'] : [] } }), false);
    assert.strictEqual(verifyGrpcAuth({ metadata: { get: (k: string) => k === 'x-internal-secret' ? [internalSecret] : [] } }), true);
  });

  await t.test('SEC-06: RabbitMQ domain event schema validation', () => {
    const valid = domainIntegrationEventSchema.safeParse({
      id: 'evt-sched-1',
      eventName: 'scheduler.job_triggered',
      aggregateId: 'job-1',
      payload: { jobId: 'job-1' }
    });
    assert.strictEqual(valid.success, true);

    const invalid = domainIntegrationEventSchema.safeParse({ id: 123 });
    assert.strictEqual(invalid.success, false);
  });
});
