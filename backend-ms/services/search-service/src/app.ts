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
import { PostgresSearchRepository } from './infrastructure/persistence/postgres-search.repository.js';
import { ISearchRepository } from './domain/repositories/search-repository.interface.js';
import { IndexDocumentUseCase, SearchQueryUseCase } from './application/use-cases/search.use-cases.js';
import {
  ListSearchDocumentsQuery,
  GetSearchDocumentByIdQuery,
  CreateSearchDocumentUseCase,
  UpdateSearchDocumentUseCase,
  DeleteSearchDocumentUseCase
} from './application/use-cases/backoffice-search.use-cases.js';
import { SearchController } from './presentation/http/search.controller.js';
import { createSearchRouter } from './presentation/http/search.routes.js';

export function createApp(customRepo?: ISearchRepository): {
  app: Express;
  repo: ISearchRepository;
  indexUseCase: IndexDocumentUseCase;
  searchUseCase: SearchQueryUseCase;
  listAllQuery: ListSearchDocumentsQuery;
  getByIdQuery: GetSearchDocumentByIdQuery;
  createUseCase: CreateSearchDocumentUseCase;
  updateUseCase: UpdateSearchDocumentUseCase;
  deleteUseCase: DeleteSearchDocumentUseCase;
} {
  const app = express();

  app.set('trust proxy', 1);
  app.use(helmet());
  const corsOrigin = process.env.CORS_ORIGIN || (process.env.NODE_ENV === 'production' ? false : '*');
  app.use(cors({ origin: corsOrigin }));
  app.use(compression());
  const metrics = createServiceMetrics('search-service');
  app.use(metrics.middleware());
  app.get('/metrics', metrics.metricsHandler());
  app.use(express.json({ limit: '1mb' }));
  app.use(correlationIdMiddleware);
  app.use(createTracingMiddleware('search-service'));
  app.use(tenantContextMiddleware());
  app.use(rateLimiter());

  const repo = customRepo || new PostgresSearchRepository();
  const indexUseCase = new IndexDocumentUseCase(repo);
  const searchUseCase = new SearchQueryUseCase(repo);
  const listAllQuery = new ListSearchDocumentsQuery(repo);
  const getByIdQuery = new GetSearchDocumentByIdQuery(repo);
  const createUseCase = new CreateSearchDocumentUseCase(repo);
  const updateUseCase = new UpdateSearchDocumentUseCase(repo);
  const deleteUseCase = new DeleteSearchDocumentUseCase(repo);

  const controller = new SearchController(
    searchUseCase,
    listAllQuery,
    getByIdQuery,
    createUseCase,
    updateUseCase,
    deleteUseCase
  );
  const router = createSearchRouter(controller);

  const healthHandler = createLivenessHandler('search-service');
  const readinessHandler = createReadinessHandler({
    serviceName: 'search-service',
    checkDb: () => dbPool.checkHealth(),
    checkBroker: () => rabbitmq.isConnected()
  });

  app.get(['/ready', '/health/ready'], readinessHandler);
  app.get(
    [
      '/health',
      '/live',
      '/health/live',
      '/api/v1/search/health',
      '/api/search/health'
    ],
    healthHandler
  );

  // Canonical Back-Office Routes (Feature F12)
  app.use('/api/v1/backoffice/search', router);
  app.use('/api/backoffice/search', router);

  app.use('/api/v1/search', router);
  app.use('/api/search', router);
  app.use('/api/v1/search/backoffice', router);
  app.use('/api/search/backoffice', router);
  app.use('/api/v1/search/admin', router);
  app.use('/api/search/admin', router);

  app.use((req, _res, next) => next(new NotFoundError(`Route ${req.method} ${req.originalUrl}`)));
  app.use(errorHandlerMiddleware);

  return {
    app,
    repo,
    indexUseCase,
    searchUseCase,
    listAllQuery,
    getByIdQuery,
    createUseCase,
    updateUseCase,
    deleteUseCase
  };
}
