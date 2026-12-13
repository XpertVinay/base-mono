import express, { Express } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import { correlationIdMiddleware } from './shared/presentation/request-context.js';
import { tenantContextMiddleware } from './shared/presentation/tenant.middleware.js';
import { rateLimiter } from './shared/presentation/rate-limiter.middleware.js';
import { createServiceMetrics } from './shared/presentation/metrics.middleware.js';
import { errorHandlerMiddleware, NotFoundError } from './shared/presentation/error-handler.middleware.js';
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
import { createOrderRouter } from './presentation/http/order.routes.js';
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

  const healthHandler = (_req: express.Request, res: express.Response) =>
    res.status(200).json({
      status: 'ok',
      service: 'order-service',
      timestamp: new Date().toISOString()
    });

  app.get(
    [
      '/health',
      '/ready',
      '/live',
      '/api/v1/orders/health',
      '/api/orders/health',
      '/api/v1/order/health',
      '/api/order/health'
    ],
    healthHandler
  );

  // Canonical Back-Office Routes (Feature F12)
  app.use('/api/v1/backoffice/orders', router);
  app.use('/api/backoffice/orders', router);

  app.use('/api/v1/orders', router);
  app.use('/api/orders', router);
  app.use('/api/v1/orders/backoffice', router);
  app.use('/api/orders/backoffice', router);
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
