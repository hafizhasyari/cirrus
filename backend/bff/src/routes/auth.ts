import type { FastifyInstance } from 'fastify';
import { requireAuth } from '../middleware/requireRole.js';

export async function registerAuthRoutes(app: FastifyInstance) {
  // requireAuth also covers the "session couldn't be checked" case (503), so
  // the frontend's bootstrap can tell an outage apart from "not logged in".
  app.get('/auth/me', async (req, reply) => {
    if (!requireAuth(req, reply)) return;
    return req.user;
  });
}
