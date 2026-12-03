import type { FastifyBaseLogger } from 'fastify';
import type { ActiveConnection, VmFetchError } from '@cirrus/shared-types';
import { CollectorError, describeFailure, fetchInstancesCached } from './cache/lock.js';
import { normalizeInstance, type VmWithConnection } from './normalize.js';

export interface ConnectionResult {
  provider: ActiveConnection['provider'];
  connectionId: string;
  vms: VmWithConnection[];
  error?: VmFetchError;
}

/**
 * Fans out to every active connection across all 5 providers in parallel —
 * the Node-side equivalent of the Go collectors' errgroup.WithContext pattern
 * (PRD §6.3 graceful degradation): one connection/provider failing never
 * blocks the rest. Unlike the old Promise.allSettled-then-collect version,
 * each connection's result is handed to `onResult` the moment it settles
 * (success, stale-cache fallback with an error, or a hard failure) instead of
 * waiting for every connection to finish — this is what lets callers stream
 * per-connection results out to the client as they arrive.
 */
export function fanOutVms(
  connections: ActiveConnection[],
  forceRefresh: boolean,
  onResult: (result: ConnectionResult) => void,
  log: FastifyBaseLogger,
): Promise<void> {
  return Promise.allSettled(
    connections.map(async (conn) => {
      try {
        const { instances, error } = await fetchInstancesCached(conn, forceRefresh);
        if (error) {
          log.warn({ connectionId: conn.connectionId, provider: conn.provider, code: error.code, detail: error.message }, 'collector fetch failed, serving stale cache');
        }
        const vms = instances.map((instance) => normalizeInstance(instance, conn, Boolean(error)));
        onResult({
          provider: conn.provider,
          connectionId: conn.connectionId,
          vms,
          ...(error
            ? { error: { provider: conn.provider, connectionId: conn.connectionId, message: error.message, code: error.code } }
            : {}),
        });
      } catch (err) {
        const { code, message } = describeFailure(err);
        if (err instanceof CollectorError) {
          log.warn({ connectionId: conn.connectionId, provider: conn.provider, code, detail: err.message }, 'collector fetch failed, no cache to fall back on');
        } else {
          log.error({ err, connectionId: conn.connectionId, provider: conn.provider }, 'unexpected failure fetching a connection');
        }
        onResult({
          provider: conn.provider,
          connectionId: conn.connectionId,
          vms: [],
          error: { provider: conn.provider, connectionId: conn.connectionId, message, code },
        });
      }
    }),
  ).then(() => undefined);
}
