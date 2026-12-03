import type { FastifyReply, FastifyRequest } from 'fastify';
import { UPSTREAM_PUBLIC_MESSAGES } from '../lib/upstreamError.js';

export function requireAuth(req: FastifyRequest, reply: FastifyReply): boolean {
  if (req.sessionUnavailable) {
    reply.code(503).send({ error: { code: 'SERVICE_UNAVAILABLE', message: UPSTREAM_PUBLIC_MESSAGES.SERVICE_UNAVAILABLE } });
    return false;
  }
  if (!req.user) {
    reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Your session has expired. Sign in again.' } });
    return false;
  }
  return true;
}

export function requireAdmin(req: FastifyRequest, reply: FastifyReply): boolean {
  if (!requireAuth(req, reply)) return false;
  if (req.user!.role !== 'admin') {
    reply.code(403).send({ error: { code: 'FORBIDDEN', message: "You don't have permission to do that." } });
    return false;
  }
  return true;
}
