import type { FastifyBaseLogger } from 'fastify';
import type { ActiveConnection, VmFetchError } from '@cirrus/shared-types';
import { CollectorError, describeFailure, fetchInstancesCached, readCachedEntry, type CacheEntry } from './cache/lock.js';
import { normalizeInstance, type VmWithConnection } from './normalize.js';

export interface ConnectionResult {
  provider: ActiveConnection['provider'];
  connectionId: string;
  vms: VmWithConnection[];
  error?: VmFetchError;
  /** When the data in this result was fetched (ISO). */
  fetchedAt?: string;
  /** Set on the first of two results for one connection: an older cached
   * copy, sent immediately while it is being refetched. */
  revalidating?: true;
}

function toResult(conn: ActiveConnection, entry: CacheEntry, revalidating = false): ConnectionResult {
  const { instances, error, fetchedAt } = entry;
  const fetchedAtIso = new Date(fetchedAt).toISOString();
  return {
    provider: conn.provider,
    connectionId: conn.connectionId,
    vms: instances.map((instance) => normalizeInstance(instance, conn, Boolean(error), fetchedAtIso)),
    fetchedAt: fetchedAtIso,
    ...(revalidating ? { revalidating: true as const } : {}),
    ...(error
      ? { error: { provider: conn.provider, connectionId: conn.connectionId, message: error.message, code: error.code } }
      : {}),
  };
}

/**
 * Fans out to every active connection across all 5 providers in parallel —
 * the Node-side equivalent of the Go collectors' errgroup.WithContext pattern
 * (PRD §6.3 graceful degradation): one connection/provider failing never
 * blocks the rest. Each connection's result is handed to `onResult` the
 * moment it settles (success, stale-cache fallback with an error, or a hard
 * failure) instead of waiting for every connection to finish — this is what
 * lets callers stream per-connection results out to the client as they
 * arrive.
 *
 * Stale-while-revalidate (not on a forced refresh): when a connection's
 * cached copy is past its freshness window but still kept, it is handed to
 * `onResult` immediately (`revalidating: true`) so the page renders without
 * waiting on the provider, then refetched, and the refetch's outcome is
 * handed over as that connection's final result.
 */
export function fanOutVms(
  connections: ActiveConnection[],
  forceRefresh: boolean,
  onResult: (result: ConnectionResult) => void,
  log: FastifyBaseLogger,
): Promise<void> {
  return Promise.allSettled(
    connections.map(async (conn) => {
      // The cached copy already sent as this connection's provisional
      // result, if any — the fallback if its refetch then throws, so the
      // final result never blanks rows the client is already showing.
      let provisional: CacheEntry | undefined;
      try {
        let refetch = forceRefresh;
        if (!forceRefresh) {
          const cached = await readCachedEntry(conn);
          if (cached?.fresh) {
            onResult(toResult(conn, cached.entry));
            return;
          }
          if (cached) {
            provisional = cached.entry;
            onResult(toResult(conn, provisional, true));
            refetch = true;
          }
        }
        const entry = await fetchInstancesCached(conn, refetch);
        if (entry.error) {
          log.warn(
            { connectionId: conn.connectionId, provider: conn.provider, code: entry.error.code, detail: entry.error.message },
            'collector fetch failed, serving stale cache',
          );
        }
        onResult(toResult(conn, entry));
      } catch (err) {
        const failure = describeFailure(err);
        const { code, message } = failure;
        if (err instanceof CollectorError) {
          log.warn(
            { connectionId: conn.connectionId, provider: conn.provider, code, detail: err.message },
            provisional ? 'collector fetch failed, serving stale cache' : 'collector fetch failed, no cache to fall back on',
          );
        } else {
          log.error({ err, connectionId: conn.connectionId, provider: conn.provider }, 'unexpected failure fetching a connection');
        }
        if (provisional) {
          onResult(toResult(conn, { ...provisional, error: failure }));
          return;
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
