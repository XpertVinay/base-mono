import type { Request, Response, NextFunction } from 'express';
import { logger } from './logger.js';

interface RecordedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  status: { code: number };
  attributes: Array<{ key: string; value: { stringValue?: string; intValue?: string } }>;
}

const MAX_SPAN_BUFFER = 500;
const spanBuffer: RecordedSpan[] = [];
let flushTimer: NodeJS.Timeout | null = null;
let serverShuttingDown = false;

export function markServerShuttingDown(): void {
  serverShuttingDown = true;
}

export function isServerShuttingDown(): boolean {
  return serverShuttingDown;
}

export function resetShutdownStateForTests(): void {
  serverShuttingDown = false;
}

function getOtlpTracesUrl(): string | null {
  if (process.env.OTEL_ENABLED === 'false') return null;
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!endpoint) return null;
  const normalized = endpoint.replace(/\/+$/, '');
  return normalized.endsWith('/v1/traces') ? normalized : `${normalized}/v1/traces`;
}

function ensureFlushTimer(serviceName: string): void {
  if (flushTimer || !getOtlpTracesUrl()) return;
  const intervalMs = parseInt(process.env.OTEL_FLUSH_INTERVAL_MS || '5000', 10);
  flushTimer = setInterval(() => {
    void flushSpans(serviceName);
  }, intervalMs);
  flushTimer.unref();
}

export async function flushSpans(serviceName?: string): Promise<void> {
  const url = getOtlpTracesUrl();
  if (!url || spanBuffer.length === 0) {
    spanBuffer.length = 0;
    return;
  }

  const batch = spanBuffer.splice(0, spanBuffer.length);
  const resolvedService = serviceName || process.env.SERVICE_NAME || 'microservice';

  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: resolvedService } },
            { key: 'deployment.environment', value: { stringValue: process.env.NODE_ENV || 'development' } }
          ]
        },
        scopeSpans: [
          {
            scope: { name: 'enterprise-ms-otel-lite', version: '1.0.0' },
            spans: batch
          }
        ]
      }
    ]
  };

  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(2000)
    });
  } catch (err: any) {
    logger.warn('OTLP span export failed', { error: err?.message || String(err) });
  }
}

export async function shutdownTelemetry(serviceName?: string): Promise<void> {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  await flushSpans(serviceName);
}

/**
 * Lightweight zero-dependency OpenTelemetry OTLP/HTTP trace exporter middleware.
 * Uses W3C traceparent context already established by correlationIdMiddleware.
 */
export function createTracingMiddleware(serviceName: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const otlpUrl = getOtlpTracesUrl();
    if (!otlpUrl) {
      next();
      return;
    }

    ensureFlushTimer(serviceName);
    const startNs = BigInt(Date.now()) * 1_000_000n;
    const hrStart = process.hrtime.bigint();
    const traceparentHeader = req.header('traceparent');
    const parentMatch = traceparentHeader?.trim().match(/^00-[0-9a-f]{32}-([0-9a-f]{16})-[0-9a-f]{2}$/i);
    const parentSpanId = parentMatch ? parentMatch[1].toLowerCase() : undefined;

    res.on('finish', () => {
      if (spanBuffer.length >= MAX_SPAN_BUFFER) {
        spanBuffer.shift();
      }
      const elapsedNs = process.hrtime.bigint() - hrStart;
      const endNs = startNs + elapsedNs;
      const ctx = req.context;
      const route = req.route?.path
        ? `${req.baseUrl || ''}${typeof req.route.path === 'string' ? req.route.path : ''}`
        : (req.originalUrl || req.path || '/').split('?')[0];

      spanBuffer.push({
        traceId: ctx?.traceId || '0'.repeat(32),
        spanId: ctx?.spanId || '0'.repeat(16),
        ...(parentSpanId ? { parentSpanId } : {}),
        name: `${req.method} ${route}`,
        kind: 2, // SPAN_KIND_SERVER
        startTimeUnixNano: startNs.toString(),
        endTimeUnixNano: endNs.toString(),
        status: { code: res.statusCode >= 500 ? 2 : 1 },
        attributes: [
          { key: 'http.method', value: { stringValue: req.method } },
          { key: 'http.route', value: { stringValue: route } },
          { key: 'http.status_code', value: { intValue: String(res.statusCode) } },
          { key: 'tenant.id', value: { stringValue: ctx?.tenantId || 'default' } },
          ...(ctx?.correlationId ? [{ key: 'correlation.id', value: { stringValue: ctx.correlationId } }] : [])
        ]
      });
    });

    next();
  };
}

export function createLivenessHandler(serviceName: string) {
  return (_req: Request, res: Response): void => {
    res.status(200).json({
      status: 'ok',
      service: serviceName,
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString()
    });
  };
}

export function createReadinessHandler(options: {
  serviceName: string;
  checkDb?: () => Promise<{ status: 'UP' | 'DOWN'; latencyMs: number; error?: string }>;
  checkBroker?: () => boolean;
}) {
  return (_req: Request, res: Response): void => {
    if (serverShuttingDown) {
      res.status(503).json({
        status: 'draining',
        service: options.serviceName,
        timestamp: new Date().toISOString()
      });
      return;
    }

    const deepCheckEnabled =
      process.env.READINESS_CHECK_DEPS === 'true' ||
      (process.env.NODE_ENV === 'production' && process.env.READINESS_CHECK_DEPS !== 'false');

    if (!deepCheckEnabled || !options.checkDb) {
      res.status(200).json({
        status: 'ok',
        service: options.serviceName,
        timestamp: new Date().toISOString()
      });
      return;
    }

    const requireBroker = process.env.READINESS_REQUIRE_RABBITMQ === 'true';
    const brokerUp = options.checkBroker ? options.checkBroker() : true;

    void options
      .checkDb()
      .then((dbHealth) => {
        const dbUp = dbHealth.status === 'UP';
        const healthy = dbUp && (!requireBroker || brokerUp);
        const statusCode = healthy ? 200 : 503;

        if (!res.headersSent) {
          res.status(statusCode).json({
            status: healthy ? 'ok' : 'degraded',
            service: options.serviceName,
            timestamp: new Date().toISOString(),
            checks: {
              database: dbHealth,
              broker: { status: brokerUp ? 'UP' : 'DOWN', required: requireBroker }
            }
          });
        }
      })
      .catch((err) => {
        if (!res.headersSent) {
          res.status(503).json({
            status: 'degraded',
            service: options.serviceName,
            timestamp: new Date().toISOString(),
            error: err?.message || 'Readiness check failed'
          });
        }
      });
  };
}
