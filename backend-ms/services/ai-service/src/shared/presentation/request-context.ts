import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';

export interface RequestContext {
  correlationId: string;
  requestStartTime: number;
  tenantId: string;
  tenantSlug?: string;
  tenantVerified?: boolean;
  authMethod?: string;
  traceId: string;
  spanId: string;
  traceparent: string;
}

declare global {
  namespace Express {
    interface Request {
      context?: RequestContext;
    }
  }
}

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

export function parseOrCreateTraceContext(header?: string): {
  traceId: string;
  spanId: string;
  traceparent: string;
} {
  const spanId = crypto.randomBytes(8).toString('hex');
  const match = header ? TRACEPARENT_RE.exec(header.trim()) : null;
  const traceId = match ? match[1].toLowerCase() : crypto.randomBytes(16).toString('hex');
  const traceparent = `00-${traceId}-${spanId}-01`;
  return { traceId, spanId, traceparent };
}

export function correlationIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const correlationId =
    (req.header('x-correlation-id') || req.header('x-request-id') || '').trim() || crypto.randomUUID();
  const tenantId = (req.header('x-tenant-id') || '').trim() || 'default';
  const trace = parseOrCreateTraceContext(req.header('traceparent'));

  req.context = {
    correlationId,
    requestStartTime: Date.now(),
    tenantId,
    tenantVerified: false,
    traceId: trace.traceId,
    spanId: trace.spanId,
    traceparent: trace.traceparent
  };

  res.setHeader('x-correlation-id', correlationId);
  res.setHeader('x-request-id', correlationId);
  res.setHeader('x-tenant-id', tenantId);
  res.setHeader('traceparent', trace.traceparent);

  next();
}
