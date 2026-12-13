import { Router } from 'express';
import { OrderController } from './order.controller.js';
import { requireAuth, requireRole } from '../../shared/presentation/auth.middleware.js';

export function createOrderRouter(controller: OrderController): Router {
  const router = Router();

  // User-scoped routes
  router.post('/', requireAuth, controller.create);
  router.get('/my', requireAuth, controller.listMyOrders);
  router.post('/:id/cancel', requireAuth, controller.cancel);

  // Backoffice order CRUD & Status Lifecycle
  router.get('/', requireAuth, requireRole(['ADMIN', 'SUPPORT']), controller.listAll);
  router.get('/:id', requireAuth, controller.getById);
  router.put('/:id', requireAuth, requireRole(['ADMIN']), controller.updateOrder);
  router.patch('/:id', requireAuth, requireRole(['ADMIN']), controller.updateOrder);
  router.patch('/:id/status', requireAuth, requireRole(['ADMIN', 'SUPPORT']), controller.updateStatus);
  router.delete('/:id', requireAuth, requireRole(['ADMIN']), controller.deleteOrder);

  return router;
}

export function createBackofficeOrderRouter(controller: OrderController): Router {
  const router = Router();

  router.get('/', requireAuth, requireRole(['ADMIN', 'SUPPORT']), controller.listAll);
  router.post('/', requireAuth, requireRole(['ADMIN']), controller.create);
  router.get('/:id', requireAuth, requireRole(['ADMIN', 'SUPPORT']), controller.getById);
  router.post('/:id/cancel', requireAuth, requireRole(['ADMIN', 'SUPPORT']), controller.cancel);
  router.put('/:id', requireAuth, requireRole(['ADMIN']), controller.updateOrder);
  router.patch('/:id', requireAuth, requireRole(['ADMIN']), controller.updateOrder);
  router.patch('/:id/status', requireAuth, requireRole(['ADMIN', 'SUPPORT']), controller.updateStatus);
  router.delete('/:id', requireAuth, requireRole(['ADMIN']), controller.deleteOrder);

  return router;
}
