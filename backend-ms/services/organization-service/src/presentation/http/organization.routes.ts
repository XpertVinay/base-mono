import { Router } from 'express';
import { OrganizationController } from './organization.controller.js';
import { requireAuth, requireRole } from '../../shared/presentation/auth.middleware.js';

export function createOrganizationRouter(controller: OrganizationController): Router {
  const router = Router();

  // Organization CRUD
  router.get('/', requireAuth, requireRole(['ADMIN']), controller.list);
  router.post('/', requireAuth, requireRole(['ADMIN']), controller.create);
  router.get('/:idOrSlug', requireAuth, controller.getOne);
  router.put('/:id', requireAuth, controller.update);
  router.patch('/:id', requireAuth, controller.update);
  router.patch('/:id/status', requireAuth, requireRole(['ADMIN']), controller.updateStatus);
  router.delete('/:id', requireAuth, requireRole(['ADMIN']), controller.delete);

  // Member Management (BOLA/IDOR object-level authorization enforced by controller)
  router.post('/:id/members', requireAuth, controller.addMember);
  router.get('/:id/members', requireAuth, controller.listMembers);
  router.patch('/:id/members/:memberId', requireAuth, controller.updateMember);
  router.delete('/:id/members/:memberId', requireAuth, controller.removeMember);

  return router;
}
