import type { FastifyInstance } from 'fastify';
import { env } from '../env.js';
import { fromBadStatus, fromFetchFailure } from '../lib/upstreamError.js';
import { requireAdmin } from '../middleware/requireRole.js';

export async function registerGcpRoutes(app: FastifyInstance) {
  app.get('/api/gcp/jwks', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;

    let upstream: Response;
    try {
      upstream = await fetch(new URL('/.well-known/jwks.json', env.authUrl), {
        headers: { 'x-request-id': req.id },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw fromFetchFailure('auth jwks', err);
    }
    if (!upstream.ok) throw fromBadStatus('auth jwks', upstream.status);

    reply
      .header('Content-Type', 'application/json')
      .header('Content-Disposition', 'attachment; filename="cirrus-jwks.json"')
      .send(await upstream.text());
  });
}
