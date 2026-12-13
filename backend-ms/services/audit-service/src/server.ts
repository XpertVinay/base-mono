import dotenv from 'dotenv';
dotenv.config();

import { createApp } from './app.js';
import { dbPool } from './shared/infrastructure/database/connection-pool.js';
import { rabbitmq } from './shared/infrastructure/messaging/rabbitmq.service.js';
import { monitoringManager } from './infrastructure/monitoring/monitoring.manager.js';
import { startAuditGrpcServer } from './grpc/audit.grpc-server.js';
import { logger } from './shared/infrastructure/logger.js';
import { assertProductionSecrets } from './shared/infrastructure/config/secrets.config.js';
import { markServerShuttingDown, shutdownTelemetry } from './shared/infrastructure/telemetry.js';

import { AuditEventRecorder } from './presentation/events/audit-event-recorder.js';

async function bootstrap() {
  assertProductionSecrets({ serviceName: 'audit-service' });
  const port = parseInt(process.env.PORT || '4011', 10);
  const grpcPort = parseInt(process.env.GRPC_PORT || '50061', 10);

  // 1. Initialize Flag-based Monitoring Adapters (CloudWatch, Prometheus, Grafana)
  await monitoringManager.init();

  // 2. Connect RabbitMQ
  await rabbitmq.connect();

  const { app, recordUseCase, queryUseCase } = createApp();

  // 3. Start Audit Event Recorder (SOLID decoupled event subscriber)
  const auditRecorder = new AuditEventRecorder(rabbitmq, recordUseCase);
  await auditRecorder.start();

  const server = app.listen(port, '0.0.0.0', () => {
    logger.info(`🚀 audit-service HTTP running at http://0.0.0.0:${port}`);
    logger.info(`📊 Prometheus metrics available at http://0.0.0.0:${port}/metrics`);
  });

  const grpcServer = startAuditGrpcServer(recordUseCase, queryUseCase, grpcPort, app);

  let isShuttingDown = false;
  const shutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    markServerShuttingDown();
    logger.info(`Received ${signal}. Gracefully shutting down audit-service...`);

    const forceTimer = setTimeout(() => {
      logger.error("Graceful shutdown timeout exceeded (10s). Forcing termination.");
      process.exit(1);
    }, 10000);
    forceTimer.unref();

    try {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      logger.info("HTTP server closed to new connections");

      await new Promise<void>((resolve) => {
        grpcServer.tryShutdown((err) => {
          if (err) {
            logger.warn("gRPC tryShutdown timed out, forcing shutdown", err);
            grpcServer.forceShutdown();
          }
          resolve();
        });
      });
      logger.info("gRPC server drained and closed");

      await rabbitmq.close();
      await dbPool.close();
      await shutdownTelemetry('audit-service');

      logger.info("audit-service shut down cleanly");
      clearTimeout(forceTimer);
      process.exit(0);
    } catch (err) {
      logger.error("Error during graceful shutdown", err);
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

bootstrap().catch(err => {
  logger.error('Fatal boot error in audit-service', err);
  process.exit(1);
});
