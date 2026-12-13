import express, { Express } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import { correlationIdMiddleware } from './shared/presentation/request-context.js';
import {
  createLivenessHandler,
  createReadinessHandler,
  createTracingMiddleware
} from './shared/infrastructure/telemetry.js';
import { dbPool } from './shared/infrastructure/database/connection-pool.js';
import { rabbitmq } from './shared/infrastructure/messaging/rabbitmq.service.js';
import { tenantContextMiddleware } from './shared/presentation/tenant.middleware.js';
import { rateLimiter } from './shared/presentation/rate-limiter.middleware.js';
import { createServiceMetrics } from './shared/presentation/metrics.middleware.js';
import { errorHandlerMiddleware, NotFoundError } from './shared/presentation/error-handler.middleware.js';
import { PostgresConfigRepository } from './infrastructure/persistence/postgres-config.repository.js';
import { CachedConfigRepository } from './infrastructure/persistence/cached-config.repository.js';
import { IConfigRepository } from './domain/repositories/config-repository.interface.js';
import {
  GetConfigQuery,
  SetConfigUseCase,
  ListConfigsQuery,
  DeleteConfigUseCase
} from './application/use-cases/config.use-cases.js';
import { ConfigController } from './presentation/http/config.controller.js';
import { createConfigRouter } from './presentation/http/config.routes.js';

export function createApp(customRepo?: IConfigRepository): { app: Express; repo: IConfigRepository } {
  const app = express();

  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors({ origin: process.env.CORS_ORIGIN || (process.env.NODE_ENV === 'production' ? false : '*') }));
  app.use(compression());
  const metrics = createServiceMetrics('config-service');
  app.use(metrics.middleware());
  app.get('/metrics', metrics.metricsHandler());
  app.use(express.json({ limit: '1mb' }));
  app.use(correlationIdMiddleware);
  app.use(createTracingMiddleware('config-service'));
  app.use(tenantContextMiddleware());
  app.use(rateLimiter());

  const baseRepo = customRepo || new PostgresConfigRepository();
  const repo = baseRepo instanceof CachedConfigRepository ? baseRepo : new CachedConfigRepository(baseRepo);
  const getQuery = new GetConfigQuery(repo);
  const setUseCase = new SetConfigUseCase(repo);
  const listQuery = new ListConfigsQuery(repo);
  const deleteUseCase = new DeleteConfigUseCase(repo);

  const controller = new ConfigController(getQuery, setUseCase, listQuery, deleteUseCase);
  const router = createConfigRouter(controller);

  // Health probes (versioned + unversioned + container probe)
  const healthHandler = createLivenessHandler('config-service');
  const readinessHandler = createReadinessHandler({
    serviceName: 'config-service',
    checkDb: () => dbPool.checkHealth(),
    checkBroker: () => rabbitmq.isConnected()
  });

  app.get(['/ready', '/health/ready'], readinessHandler);
  app.get(
    [
      '/health',
      '/live',
      '/health/live',
      '/api/v1/config/health',
      '/api/config/health',
      '/api/v1/health',
      '/api/health'
    ],
    healthHandler
  );

  // Canonical Back-Office Routes (Feature F12)
  app.use('/api/v1/backoffice/config', router);
  app.use('/api/backoffice/config', router);

  app.use('/api/v1/config', router);
  app.use('/api/config', router);

  app.use((req, _res, next) => next(new NotFoundError(`Route ${req.method} ${req.originalUrl}`)));
  app.use(errorHandlerMiddleware);

  return { app, repo };
}
