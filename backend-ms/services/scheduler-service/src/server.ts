import dotenv from 'dotenv';
dotenv.config();

import crypto from 'node:crypto';
import os from 'node:os';
import { createApp } from './app.js';
import { dbPool } from './shared/infrastructure/database/connection-pool.js';
import { rabbitmq } from './shared/infrastructure/messaging/rabbitmq.service.js';
import { OutboxRelayWorker, recordOutboxEventStandalone } from './shared/infrastructure/messaging/outbox-publisher.js';
import { PostgresSchedulerRepository } from './infrastructure/persistence/postgres-scheduler.repository.js';
import { startSchedulerGrpcServer } from './grpc/scheduler.grpc-server.js';
import { logger } from './shared/infrastructure/logger.js';
import { assertProductionSecrets } from './shared/infrastructure/config/secrets.config.js';
import { markServerShuttingDown, shutdownTelemetry } from './shared/infrastructure/telemetry.js';

async function bootstrap() {
  assertProductionSecrets({ serviceName: 'scheduler-service' });
  const port = parseInt(process.env.PORT || '4005', 10);
  const grpcPort = parseInt(process.env.GRPC_PORT || '50055', 10);
  await rabbitmq.connect();

  const outboxWorker = new OutboxRelayWorker('scheduler');
  outboxWorker.start();

  const { app, repo, tasks, listQuery, createUseCase, triggerUseCase } = createApp();
  const workerId = `${os.hostname()}-${process.pid}`;
  const tickIntervalMs = parseInt(process.env.SCHEDULER_TICK_INTERVAL_MS || '15000', 10);
  let tickRunning = false;

  const schedulerTickTimer = setInterval(async () => {
    if (tickRunning || process.env.SCHEDULER_TICK_ENABLED === 'false') return;
    if (!(repo instanceof PostgresSchedulerRepository)) return;
    tickRunning = true;
    try {
      const claimed = await repo.claimDueJobs(workerId, 60, 10);
      for (const job of claimed) {
        const tid = job.tenantId || 'default';
        try {
          const task = tasks.get(job.name);
          if (task) {
            await task();
          }
          const completedAt = new Date();
          const nextRun = new Date(completedAt.getTime() + 5 * 60_000);
          await repo.releaseJobLease(job.id, tid, completedAt, nextRun);
          await recordOutboxEventStandalone('scheduler', {
            id: crypto.randomUUID(),
            tenantId: tid,
            aggregateId: job.id,
            routingKey: 'scheduler.job_executed',
            eventName: 'scheduler.job_executed',
            payload: { jobId: job.id, name: job.name, tenantId: tid, workerId, executedAt: completedAt.toISOString() },
            version: 1
          }).catch(() => {});
        } catch (jobErr: any) {
          logger.error(`Scheduled job '${job.name}' (${job.id}) execution failed`, jobErr);
          await repo.releaseJobLease(job.id, tid, new Date()).catch(() => {});
        }
      }
    } catch (tickErr: any) {
      logger.warn('Scheduler distributed claim tick skipped', { error: tickErr?.message || String(tickErr) });
    } finally {
      tickRunning = false;
    }
  }, tickIntervalMs);
  schedulerTickTimer.unref();

  const server = app.listen(port, '0.0.0.0', () => {
    logger.info(`🚀 scheduler-service HTTP running at http://0.0.0.0:${port}`);
  });

  const grpcServer = startSchedulerGrpcServer(listQuery, createUseCase, triggerUseCase, grpcPort, app);

  let isShuttingDown = false;
  const shutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    markServerShuttingDown();
    logger.info(`Received ${signal}. Gracefully shutting down scheduler-service...`);

    clearInterval(schedulerTickTimer);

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
      await shutdownTelemetry('scheduler-service');

      logger.info("scheduler-service shut down cleanly");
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
  logger.error('Fatal boot error in scheduler-service', err);
  process.exit(1);
});
