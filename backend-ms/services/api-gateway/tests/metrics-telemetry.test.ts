import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Duplex } from 'node:stream';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { createServiceMetrics, normalizeMetricRoute } from '../src/shared/presentation/metrics.middleware.js';

function invokeApp(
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

test('Prometheus Telemetry & /metrics Exposition on API Gateway', async (t) => {
  await t.test('Normalizes dynamic IDs and strips query strings to prevent label cardinality explosion', () => {
    const mockUuidReq = { originalUrl: '/api/v1/orders/550e8400-e29b-41d4-a716-446655440000?include=items' } as any;
    const mockNumReq = { originalUrl: '/api/v1/users/987654/sessions' } as any;
    const mockPrefixReq = { originalUrl: '/api/v1/transactions/ord_9182371' } as any;
    const mockStaticReq = { originalUrl: '/api/v1/audit/metrics/summary' } as any;
    const mockExpressRouteReq = {
      baseUrl: '/api/v1/orders',
      route: { path: '/:id' },
      originalUrl: '/api/v1/orders/12345'
    } as any;

    assert.equal(normalizeMetricRoute(mockUuidReq), '/api/v1/orders/:id');
    assert.equal(normalizeMetricRoute(mockNumReq), '/api/v1/users/:id/sessions');
    assert.equal(normalizeMetricRoute(mockPrefixReq), '/api/v1/transactions/:id');
    assert.equal(normalizeMetricRoute(mockStaticReq), '/api/v1/audit/metrics/summary');
    assert.equal(normalizeMetricRoute(mockExpressRouteReq), '/api/v1/orders/:id');
  });

  await t.test('Bounds distinct route series at maxSeries with __other__ fallback', () => {
    const registry = createServiceMetrics('test-service', { maxSeries: 2 });
    registry.recordHttpRequest('GET', '/route-a', 200, 0.01);
    registry.recordHttpRequest('GET', '/route-b', 200, 0.02);
    registry.recordHttpRequest('GET', '/route-c', 404, 0.03);

    const output = registry.renderMetrics();
    assert.ok(output.includes('route="/route-a"'));
    assert.ok(output.includes('route="/route-b"'));
    assert.ok(output.includes('route="__other__"'));
    assert.equal(output.includes('route="/route-c"'), false);
  });

  await t.test('Exposes /metrics unauthenticated, unthrottled, with HTTP, gRPC, and Node.js runtime metrics', async () => {
    const mockGrpcManager: any = {
      getTarget: () => 'order-service:50056',
      getServiceMap: () => ({}),
      getCircuitBreakerStatus: () => ({ status: 'CLOSED', failures: 0 }),
      dispatch: async () => ({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ status: true, data: [] }))
      }),
      healthCheck: async () => ({ status: 'UP', latencyMs: 2, protocol: 'grpc', target: 'localhost:50056' }),
      closeAll: () => {}
    };

    const { app } = createApp({ grpcClientManager: mockGrpcManager });

    // Generate HTTP + downstream gRPC dispatch traffic
    const healthRes = await invokeApp(app, 'GET', '/api/v1/health');
    assert.equal(healthRes.status, 200);

    const dispatchRes = await invokeApp(app, 'GET', '/api/v1/orders/550e8400-e29b-41d4-a716-446655440000');
    assert.equal(dispatchRes.status, 200);

    // Scrape /metrics repeatedly (beyond rate limit window if throttled)
    let metricsRes = await invokeApp(app, 'GET', '/metrics');
    for (let i = 0; i < 5; i++) {
      metricsRes = await invokeApp(app, 'GET', '/metrics');
      assert.equal(metricsRes.status, 200);
    }

    assert.match(String(metricsRes.headers['content-type']), /text\/plain/);
    const body = metricsRes.text;

    assert.ok(body.includes('# TYPE http_requests_total counter'));
    assert.ok(body.includes('http_requests_total{service="api-gateway",method="GET",route="/api/v1/health",status_code="200"} 1'));
    assert.ok(body.includes('http_requests_total{service="api-gateway",method="GET",route="/api/v1/orders/:id",status_code="200"} 1'));
    assert.ok(body.includes('# TYPE http_request_duration_seconds histogram'));
    assert.ok(body.includes('http_request_duration_seconds_bucket{service="api-gateway",method="GET",route="/api/v1/orders/:id",le="+Inf"} 1'));
    assert.ok(body.includes('http_requests_in_flight{service="api-gateway"} 0'));
    assert.ok(body.includes('process_resident_memory_bytes{service="api-gateway"}'));
    assert.ok(body.includes('process_cpu_seconds_total{service="api-gateway"}'));
    assert.ok(body.includes('gateway_grpc_requests_total{service="api-gateway",target_service="order-service",status_code="200",circuit_breaker="CLOSED"} 1'));
    assert.ok(body.includes('gateway_grpc_request_duration_seconds_count{service="api-gateway",target_service="order-service"} 1'));
    assert.ok(body.includes('gateway_grpc_circuit_breaker_state{service="api-gateway",target_service="order-service"} 0'));
  });
});
