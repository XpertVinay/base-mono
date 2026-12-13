import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Duplex } from 'node:stream';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { AuditLog } from '../src/domain/entities/audit-log.entity.js';
import { IAuditRepository, AuditQueryFilter } from '../src/domain/repositories/audit-repository.interface.js';

class InMemoryMetricsAuditRepo implements IAuditRepository {
  public logs: AuditLog[] = [];
  async save(log: AuditLog): Promise<void> {
    this.logs.push(log);
  }
  async findById(id: string): Promise<AuditLog | null> {
    return this.logs.find((l) => l.id === id) || null;
  }
  async query(_filter: AuditQueryFilter): Promise<AuditLog[]> {
    return this.logs;
  }
  async delete(id: string): Promise<boolean> {
    const idx = this.logs.findIndex((l) => l.id === id);
    if (idx < 0) return false;
    this.logs.splice(idx, 1);
    return true;
  }
}

function invokeAuditApp(
  app: Express,
  method: string,
  urlPath: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: Record<string, any>; text: string }> {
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
    req.headers = headers;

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
      resolve({
        status: res.statusCode,
        headers: res.getHeaders(),
        text: bodyPart
      });
      return origEnd(chunk, ...args);
    }) as any;

    res.on('error', reject);
    (app as any)(req, res);
    req.push(null);
  });
}

test('Audit Service /metrics exposes unified HTTP, runtime, and audit domain metrics without duplicate families', async () => {
  const repo = new InMemoryMetricsAuditRepo();
  const { app, recordUseCase } = createApp(repo);

  await recordUseCase.execute({
    tenantId: 'default',
    action: 'TEST_PROMETHEUS_CRITICAL_EVENT',
    resource: 'TransactionService',
    severity: 'CRITICAL'
  });

  const healthRes = await invokeAuditApp(app, 'GET', '/health');
  assert.equal(healthRes.status, 200);

  const metricsRes = await invokeAuditApp(app, 'GET', '/metrics');
  assert.equal(metricsRes.status, 200);
  assert.match(String(metricsRes.headers['content-type']), /text\/plain/);

  const body = metricsRes.text;

  // Verify no duplicate # TYPE declarations (critical for Prometheus scraper acceptance)
  const typeLines = body.split('\n').filter((line) => line.startsWith('# TYPE '));
  const uniqueTypeLines = new Set(typeLines);
  assert.equal(typeLines.length, uniqueTypeLines.size, 'Prometheus /metrics must not emit duplicate # TYPE declarations');

  // Verify HTTP + Runtime metrics
  assert.ok(body.includes('http_requests_total{service="audit-service",method="GET",route="/health",status_code="200"} 1'));
  assert.ok(body.includes('http_request_duration_seconds_count{service="audit-service",method="GET",route="/health"} 1'));
  assert.ok(body.includes('process_resident_memory_bytes{service="audit-service"}'));

  // Verify Audit domain metrics
  assert.ok(body.includes('audit_events_total{action="TEST_PROMETHEUS_CRITICAL_EVENT",severity="CRITICAL",resource="TransactionService"}'));
  assert.ok(body.includes('audit_errors_total{severity="CRITICAL",resource="TransactionService"}'));
  assert.ok(body.includes('customer_impact_risk_score'));
});
