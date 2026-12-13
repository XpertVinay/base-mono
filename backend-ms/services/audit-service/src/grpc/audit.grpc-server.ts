import crypto from 'crypto';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import path from 'path';
import { fileURLToPath } from 'url';
import type { Express } from 'express';
import jwt from 'jsonwebtoken';
import { RecordAuditLogUseCase, QueryAuditLogsQuery } from '../application/use-cases/audit.use-cases.js';
import { AuditSeverity } from '../domain/entities/audit-log.entity.js';
import { logger } from '../shared/infrastructure/logger.js';
import { invokeExpressApp } from './express-grpc-bridge.js';
import { redactSensitiveData } from '../presentation/http/audit.controller.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function safeCompare(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyGrpcAuth(call: any): boolean {
  const internalSecret = process.env.INTERNAL_SERVICE_SECRET || 'dev-internal-service-secret-token-32-chars';
  const metadataSecret = call.metadata?.get?.('x-internal-secret')?.[0];
  if (metadataSecret && safeCompare(metadataSecret, internalSecret)) {
    return true;
  }
  const reqSecret = call.request?.headers?.['x-internal-secret'];
  if (reqSecret && safeCompare(reqSecret, internalSecret)) {
    return true;
  }
  const authHeader = call.metadata?.get?.('authorization')?.[0] || call.request?.headers?.['authorization'];
  if (authHeader && typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.substring(7);
    const pubKey = (process.env.JWT_PUBLIC_KEY || process.env.IAM_JWT_PUBLIC_KEY)?.replace(/\\n/g, '\n');
    if (pubKey) {
      try {
        jwt.verify(token, pubKey, { algorithms: ['RS256'] });
        return true;
      } catch {
        // Fall back to HS256 if RS256 fails or is not matching
      }
    }
    const jwtSecret = process.env.JWT_SECRET || 'dev-jwt-super-secret-key-for-iam-service-32-chars';
    try {
      jwt.verify(token, jwtSecret);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function startAuditGrpcServer(
  recordUseCase: RecordAuditLogUseCase,
  queryUseCase: QueryAuditLogsQuery,
  port: number = 50061,
  app?: Express
): grpc.Server {
  const protoPath = path.resolve(__dirname, '../proto/audit.proto');
  const packageDef = protoLoader.loadSync(protoPath, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true
  });

  const protoDescriptor = grpc.loadPackageDefinition(packageDef) as any;
  const auditProto = protoDescriptor.audit;

  const server = new grpc.Server();

  server.addService(auditProto.AuditService.service, {
    RecordAuditLog: async (call: any, callback: any) => {
      if (!verifyGrpcAuth(call)) {
        return callback({
          code: grpc.status.UNAUTHENTICATED,
          message: 'Unauthenticated gRPC invocation: valid x-internal-secret or token required'
        });
      }
      const requestId = `grpc-audit-${Date.now()}`;
      try {
        const req = call.request;
        let details = {};
        if (req.detailsJson) {
          try { details = JSON.parse(req.detailsJson); } catch {}
        }
        details = redactSensitiveData(details);

        const tenantId = call.metadata?.get('x-tenant-id')?.[0]?.toString() || req.tenantId || 'default';
        const result = await recordUseCase.execute({
          tenantId,
          actorId: req.actorId || undefined,
          actorEmail: req.actorEmail || undefined,
          action: req.action,
          resource: req.resource,
          resourceId: req.resourceId || undefined,
          severity: (req.severity as AuditSeverity) || 'INFO',
          details,
          ipAddress: req.ipAddress || undefined,
          correlationId: req.correlationId || undefined
        });

        const log = result.getValue();
        const logId = log.id;
        const timestamp = String(log.createdAt);

        callback(null, {
          status: true,
          message: 'Audit log recorded successfully',
          errors: [],
          meta_data: {
            request_id: requestId,
            timestamp: new Date().toISOString(),
            debug_data: { service: 'audit-service', rpc: 'RecordAuditLog' },
            further_steps: []
          },
          data: { logId, timestamp },
          success: true,
          logId,
          timestamp
        });
      } catch (err: any) {
        callback({ code: grpc.status.INTERNAL, message: err.message });
      }
    },

    QueryAuditLogs: async (call: any, callback: any) => {
      if (!verifyGrpcAuth(call)) {
        return callback({
          code: grpc.status.UNAUTHENTICATED,
          message: 'Unauthenticated gRPC invocation: valid x-internal-secret or token required'
        });
      }
      const requestId = `grpc-audit-${Date.now()}`;
      try {
        const req = call.request;
        const tenantId = call.metadata?.get('x-tenant-id')?.[0]?.toString() || req.tenantId || 'default';
        const result = await queryUseCase.execute({
          tenantId,
          actorId: req.actorId || undefined,
          resource: req.resource || undefined,
          action: req.action || undefined,
          limit: req.limit || 50
        });

        const items = result.getValue().map(l => ({
          id: l.id,
          actorId: l.actorId || '',
          actorEmail: l.actorEmail || '',
          action: l.action,
          resource: l.resource,
          resourceId: l.resourceId || '',
          severity: l.severity,
          detailsJson: JSON.stringify(l.details || {}),
          ipAddress: l.ipAddress || '',
          correlationId: l.correlationId || '',
          timestamp: String(l.createdAt)
        }));

        callback(null, {
          status: true,
          message: 'Audit logs retrieved successfully',
          errors: [],
          meta_data: {
            request_id: requestId,
            timestamp: new Date().toISOString(),
            debug_data: { service: 'audit-service', rpc: 'QueryAuditLogs' },
            pagination: {
              page: 1,
              limit: req.limit || 50,
              total: items.length,
              total_pages: 1,
              has_next: false
            },
            further_steps: []
          },
          data: { items },
          items
        });
      } catch (err: any) {
        callback({ code: grpc.status.INTERNAL, message: err.message });
      }
    },

    HealthCheck: (_call: any, callback: any) => {
      callback(null, {
        status: true,
        service: 'audit-service',
        version: 'v1',
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime())
      });
    },

    Dispatch: async (call: any, callback: any) => {
      if (!verifyGrpcAuth(call)) {
        return callback({
          code: grpc.status.UNAUTHENTICATED,
          message: 'Unauthenticated gRPC invocation: valid x-internal-secret or token required'
        });
      }
      try {
        if (!app) {
          return callback({
            code: grpc.status.UNIMPLEMENTED,
            message: 'Express dispatch app not attached to Audit gRPC server'
          });
        }
        const response = await invokeExpressApp(app, call.request);
        callback(null, response);
      } catch (err: any) {
        callback({
          code: grpc.status.INTERNAL,
          message: err.message || 'Failed to dispatch request in audit-service'
        });
      }
    }
  });

  server.bindAsync(
    `0.0.0.0:${port}`,
    grpc.ServerCredentials.createInsecure(),
    (err, boundPort) => {
      if (err) {
        logger.error('Failed to bind Audit gRPC server', err);
        return;
      }
      logger.info(`⚡ Audit gRPC service running at 0.0.0.0:${boundPort}`);
    }
  );

  return server;
}
