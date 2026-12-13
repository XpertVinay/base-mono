import dotenv from 'dotenv';
dotenv.config();

import { createApp } from './app.js';
import { dbPool } from './shared/infrastructure/database/connection-pool.js';
import { rabbitmq } from './shared/infrastructure/messaging/rabbitmq.service.js';
import { OutboxRelayWorker } from './shared/infrastructure/messaging/outbox-publisher.js';
import { startOrderGrpcServer } from './grpc/order.grpc-server.js';
import { logger } from './shared/infrastructure/logger.js';
import { assertProductionSecrets } from './shared/infrastructure/config/secrets.config.js';
import { markServerShuttingDown, shutdownTelemetry } from './shared/infrastructure/telemetry.js';

import { TransactionCompletedOrderHandler } from './presentation/events/transaction-completed.handler.js';

async function bootstrap() {
  assertProductionSecrets({ serviceName: 'order-service' });
  const port = parseInt(process.env.PORT || '4006', 10);
  const grpcPort = parseInt(process.env.GRPC_PORT || '50056', 10);
  await rabbitmq.connect();

  const outboxWorker = new OutboxRelayWorker('orders');
  outboxWorker.start();

  const { app, repo, createUseCase, cancelUseCase, getByIdQuery, listMyQuery } = createApp();

  // SOLID Event Consumer: Dedicated transaction completion handler
  const transactionHandler = new TransactionCompletedOrderHandler(repo);
  await rabbitmq.subscribe(
    transactionHandler.queueName,
    [transactionHandler.eventName],
    async (event) => {
      await transactionHandler.handle(event as any);
    }
  );

  const server = app.listen(port, '0.0.0.0', () => {
    logger.info(`🚀 order-service HTTP running at http://0.0.0.0:${port}`);
  });

  const grpcServer = startOrderGrpcServer(
    { createUseCase, cancelUseCase, getByIdQuery, listMyQuery },
    grpcPort,
    app
  );

  let isShuttingDown = false;
  const shutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    markServerShuttingDown();
    logger.info(`Received ${signal}. Gracefully shutting down order-service...`);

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

      await outboxWorker.stop();
      await rabbitmq.close();
      await dbPool.close();
      await shutdownTelemetry('order-service');

      logger.info("order-service shut down cleanly");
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
  logger.error('Fatal boot error in order-service', err);
  process.exit(1);
});
