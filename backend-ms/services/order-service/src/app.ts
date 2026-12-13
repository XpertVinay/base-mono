import express, { Express } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import { correlationIdMiddleware } from './shared/presentation/request-context.js';
import { tenantContextMiddleware } from './shared/presentation/tenant.middleware.js';
import { rateLimiter } from './shared/presentation/rate-limiter.middleware.js';
import { createServiceMetrics } from './shared/presentation/metrics.middleware.js';
import { errorHandlerMiddleware, NotFoundError } from './shared/presentation/error-handler.middleware.js';
import { rabbitmq } from './shared/infrastructure/messaging/rabbitmq.service.js';
import {
  createLivenessHandler,
  createReadinessHandler,
  createTracingMiddleware
} from './shared/infrastructure/telemetry.js';
import { dbPool } from './shared/infrastructure/database/connection-pool.js';
import { PostgresOrderRepository } from './infrastructure/persistence/postgres-order.repository.js';
import { IOrderRepository } from './domain/repositories/order-repository.interface.js';
import {
  CreateOrderUseCase,
  CancelOrderUseCase,
  GetOrderByIdQuery,
  ListMyOrdersQuery
} from './application/commands/order.commands.js';
import {
  ListAllOrdersQuery,
  GetBackofficeOrderByIdQuery,
  UpdateOrderStatusUseCase,
  UpdateOrderUseCase,
  DeleteOrderUseCase
} from './application/commands/backoffice-order.use-cases.js';
import { OrderController } from './presentation/http/order.controller.js';
import { createOrderRouter, createBackofficeOrderRouter } from './presentation/http/order.routes.js';
import { InventoryGrpcClient } from './grpc/inventory-grpc.client.js';

export function createApp(customRepo?: IOrderRepository): {
  app: Express;
  repo: IOrderRepository;
  createUseCase: CreateOrderUseCase;
  cancelUseCase: CancelOrderUseCase;
  getByIdQuery: GetOrderByIdQuery;
  listMyQuery: ListMyOrdersQuery;
  listAllQuery: ListAllOrdersQuery;
  updateOrderStatusUseCase: UpdateOrderStatusUseCase;
  updateOrderUseCase: UpdateOrderUseCase;
  deleteOrderUseCase: DeleteOrderUseCase;
} {
  const app = express();

  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors({ origin: process.env.CORS_ORIGIN || '*' }));
  app.use(compression());
  const metrics = createServiceMetrics('order-service');
  app.use(metrics.middleware());
  app.get('/metrics', metrics.metricsHandler());
  app.use(express.json({ limit: '1mb' }));
  app.use(correlationIdMiddleware);
  app.use(createTracingMiddleware('order-service'));
  app.use(tenantContextMiddleware());
  app.use(rateLimiter());

  const repo = customRepo || new PostgresOrderRepository();
  const inventoryClient = new InventoryGrpcClient();

  const createUseCase = new CreateOrderUseCase(repo, inventoryClient);
  const cancelUseCase = new CancelOrderUseCase(repo, inventoryClient);
  const getByIdQuery = new GetOrderByIdQuery(repo);
  const listMyQuery = new ListMyOrdersQuery(repo);
  const listAllQuery = new ListAllOrdersQuery(repo);
  const getBackofficeOrderByIdQuery = new GetBackofficeOrderByIdQuery(repo);
  const updateOrderStatusUseCase = new UpdateOrderStatusUseCase(repo);
  const updateOrderUseCase = new UpdateOrderUseCase(repo);
  const deleteOrderUseCase = new DeleteOrderUseCase(repo);

  const controller = new OrderController(
    createUseCase,
    cancelUseCase,
    getByIdQuery,
    listMyQuery,
    listAllQuery,
    getBackofficeOrderByIdQuery,
    updateOrderStatusUseCase,
    updateOrderUseCase,
    deleteOrderUseCase
  );
  const router = createOrderRouter(controller);
  const backofficeRouter = createBackofficeOrderRouter(controller);

  const healthHandler = createLivenessHandler('order-service');
  const readinessHandler = createReadinessHandler({
    serviceName: 'order-service',
    checkDb: () => dbPool.checkHealth(),
    checkBroker: () => rabbitmq.isConnected()
  });

  app.get(['/ready', '/health/ready'], readinessHandler);
  app.get(
    [
      '/health',
      '/live',
      '/health/live',
      '/api/v1/orders/health',
      '/api/orders/health',
      '/api/v1/order/health',
      '/api/order/health'
    ],
    healthHandler
  );

  // Canonical Back-Office Routes (Feature F12)
  app.use('/api/v1/backoffice/orders', backofficeRouter);
  app.use('/api/backoffice/orders', backofficeRouter);
  app.use('/api/v1/orders/backoffice/orders', backofficeRouter);
  app.use('/api/orders/backoffice/orders', backofficeRouter);
  app.use('/api/v1/orders/backoffice', backofficeRouter);
  app.use('/api/orders/backoffice', backofficeRouter);

  app.use('/api/v1/orders', router);
  app.use('/api/orders', router);
  app.use('/api/v1/orders/admin', router);
  app.use('/api/orders/admin', router);

  app.use((req, _res, next) => next(new NotFoundError(`Route ${req.method} ${req.originalUrl}`)));
  app.use(errorHandlerMiddleware);

  return {
    app,
    repo,
    createUseCase,
    cancelUseCase,
    getByIdQuery,
    listMyQuery,
    listAllQuery,
    updateOrderStatusUseCase,
    updateOrderUseCase,
    deleteOrderUseCase
  };
}
