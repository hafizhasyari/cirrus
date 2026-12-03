import type { FastifyInstance } from 'fastify';
import { deleteUser, inviteUser, listUsers, relayRbacResponse, updateUser } from '../clients/rbacClient.js';
import { requireAdmin } from '../middleware/requireRole.js';

export async function registerUserRoutes(app: FastifyInstance) {
  app.get('/api/users', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return listUsers();
  });

  app.post('/api/users', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return relayRbacResponse(reply, await inviteUser(req.body, req.user!.id));
  });

  app.patch<{ Params: { id: string } }>('/api/users/:id', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return relayRbacResponse(reply, await updateUser(req.params.id, req.body, req.user!.id));
  });

  app.delete<{ Params: { id: string } }>('/api/users/:id', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return relayRbacResponse(reply, await deleteUser(req.params.id, req.user!.id));
  });
}
