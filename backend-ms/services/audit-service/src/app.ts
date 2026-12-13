import express, { Express } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import { correlationIdMiddleware } from './shared/presentation/request-context.js';
import { tenantContextMiddleware } from './shared/presentation/tenant.middleware.js';
import { rateLimiter } from './shared/presentation/rate-limiter.middleware.js';
import { createServiceMetrics } from './shared/presentation/metrics.middleware.js';
import { errorHandlerMiddleware, NotFoundError } from './shared/presentation/error-handler.middleware.js';
import { monitoringManager } from './infrastructure/monitoring/monitoring.manager.js';
import { PostgresAuditRepository } from './infrastructure/persistence/postgres-audit.repository.js';
import { IAuditRepository } from './domain/repositories/audit-repository.interface.js';
import {
  RecordAuditLogUseCase,
  QueryAuditLogsQuery,
  GetAuditLogByIdQuery,
  DeleteAuditLogUseCase
} from './application/use-cases/audit.use-cases.js';
import { AuditController } from './presentation/http/audit.controller.js';
import { createAuditRouter } from './presentation/http/audit.routes.js';

export function createApp(customRepo?: IAuditRepository): {
  app: Express;
  repo: IAuditRepository;
  recordUseCase: RecordAuditLogUseCase;
  queryUseCase: QueryAuditLogsQuery;
  getByIdQuery: GetAuditLogByIdQuery;
  deleteLogUseCase: DeleteAuditLogUseCase;
} {
  const app = express();

  app.set('trust proxy', 1);
  app.use(helmet());
  const corsOrigin = process.env.CORS_ORIGIN || (process.env.NODE_ENV === 'production' ? false : '*');
  app.use(cors({ origin: corsOrigin }));
  app.use(compression());
  const repo = customRepo || new PostgresAuditRepository();
  const recordUseCase = new RecordAuditLogUseCase(repo);
  const queryUseCase = new QueryAuditLogsQuery(repo);
  const getByIdQuery = new GetAuditLogByIdQuery(repo);
  const deleteLogUseCase = new DeleteAuditLogUseCase(repo);

  const metrics = createServiceMetrics('audit-service');
  metrics.registerExtraCollector(() => monitoringManager.prometheusAdapter.getMetricsOutput());

  const controller = new AuditController(
    recordUseCase,
    queryUseCase,
    getByIdQuery,
    deleteLogUseCase,
    () => metrics.renderMetrics()
  );
  const router = createAuditRouter(controller, recordUseCase);

  app.use(metrics.middleware());
  app.get('/metrics', controller.getMetrics);

  app.use(express.json({ limit: '1mb' }));
  app.use(correlationIdMiddleware);
  app.use(tenantContextMiddleware());
  app.use(rateLimiter());

  // Health endpoints
  const healthHandler = (_req: express.Request, res: express.Response) =>
    res.status(200).json({
      status: 'ok',
      service: 'audit-service',
      timestamp: new Date().toISOString()
    });

  app.get(
    [
      '/health',
      '/ready',
      '/live',
      '/api/v1/audit/health',
      '/api/audit/health'
    ],
    healthHandler
  );

  // Canonical Back-Office Routes (Feature F12)
  app.use('/api/v1/backoffice/audit', router);
  app.use('/api/backoffice/audit', router);

  app.use('/api/v1/audit', router);
  app.use('/api/audit', router);
  app.use('/api/v1/audit/backoffice', router);
  app.use('/api/audit/backoffice', router);

  app.use((req, _res, next) => next(new NotFoundError(`Route ${req.method} ${req.originalUrl}`)));
  app.use(errorHandlerMiddleware);

  return { app, repo, recordUseCase, queryUseCase, getByIdQuery, deleteLogUseCase };
}
