import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Vm, VmStreamFrame } from '@cirrus/shared-types';
import { streamAggregatorVms } from '../clients/aggregatorClient.js';
import { UPSTREAM_PUBLIC_MESSAGES, UpstreamError, type UpstreamCode } from '../lib/upstreamError.js';
import { requireAuth } from '../middleware/requireRole.js';

// `vms` and `error` on a `connection` frame, and `connectionIds` on the
// `start` frame, are all filtered to the requester's assigned connections
// (admins see everything) — a Viewer gets zero signal, not even an outage
// notice, about a connection outside their own assignment, the same as they
// get zero signal about its VMs. Only a `connection` frame's bare existence
// stays unscoped (one frame per system connection still arrives regardless
// of role) so the stream shape/heartbeat behavior is unaffected. The
// Aggregator's `connection` frames actually carry `connectionId` on each VM
// (VmWithConnection, structurally assignable to the wire type's `Vm[]`) so it
// can be stripped here, same as the pre-streaming route used to.
export function scopeFrame(frame: VmStreamFrame, req: FastifyRequest): VmStreamFrame {
  if (frame.type === 'start') {
    if (req.user!.role === 'admin') return frame;
    return { ...frame, connectionIds: frame.connectionIds.filter((id) => req.user!.connectionIds.includes(id)) };
  }
  if (frame.type !== 'connection') return frame;
  const vms = frame.vms as (Vm & { connectionId: string })[];
  const visible = req.user!.role === 'admin' || req.user!.connectionIds.includes(frame.connectionId);
  return {
    ...frame,
    vms: visible ? vms.map(({ connectionId, ...vm }) => vm) : [],
    error: visible ? frame.error : undefined,
    fetchedAt: visible ? frame.fetchedAt : undefined,
  };
}

async function relay(req: FastifyRequest, reply: FastifyReply, path: '/vms' | '/vms/refresh') {
  if (!requireAuth(req, reply)) return;

  reply.hijack();
  // Small/frequent writes (one per connection frame, plus the Aggregator's
  // heartbeat pings) are exactly what Nagle-style coalescing affects —
  // disable it so each relayed write hits the wire promptly.
  reply.raw.socket?.setNoDelay(true);
  // Hijacked, so headers set on `reply` (incl. server.ts's x-request-id)
  // never reach the wire — repeat it here by hand.
  reply.raw.writeHead(200, {
    'Content-Type': 'application/x-ndjson',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
    'X-Request-Id': req.id,
  });

  // The 200 is already on the wire, so a failure can't change the status —
  // it's reported as a terminal `error` frame instead. Never a fake `done`:
  // that made an aggregator outage look like a successful, empty refresh.
  const writeError = (code: UpstreamCode) => {
    const frame: VmStreamFrame = { type: 'error', code, message: UPSTREAM_PUBLIC_MESSAGES[code], ref: req.id.slice(0, 8) };
    reply.raw.write(`${JSON.stringify(frame)}\n`);
  };

  let sawDone = false;
  try {
    await streamAggregatorVms(path, (frame) => {
      if (frame.type === 'done') sawDone = true;
      reply.raw.write(`${JSON.stringify(scopeFrame(frame, req))}\n`);
    });
    if (!sawDone) {
      req.log.error(`aggregator ${path} stream ended without a done frame`);
      writeError('UPSTREAM_ERROR');
    }
  } catch (err) {
    req.log.error({ err }, `failed to relay aggregator ${path} stream`);
    writeError(err instanceof UpstreamError ? err.code : 'UPSTREAM_ERROR');
  } finally {
    reply.raw.end();
  }
}

export async function registerVmRoutes(app: FastifyInstance) {
  app.get('/api/vms', (req, reply) => relay(req, reply, '/vms'));
  app.post('/api/vms/refresh', (req, reply) => relay(req, reply, '/vms/refresh'));
}
