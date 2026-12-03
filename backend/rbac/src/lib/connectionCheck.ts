import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { isCredentialProblem } from '@cirrus/shared-types';
import { db } from '../db/client.js';
import { cloudConnections } from '../db/schema.js';
import { writeAudit } from './audit.js';
import { testConnectionViaCollector, type CollectorTestOutcome } from './collectorClient.js';
import { FAILURE_MSG } from '../data/providers.js';
import { connectionCheckTotal } from './metrics.js';

export type ConnectionRow = typeof cloudConnections.$inferSelect;

export interface RunConnectionCheckOptions {
  /** The clicking user for a manual /test call; null for the scheduler. */
  actorUserId?: string | null;
  /** Distinguishes an automated pass from a human-initiated click in the audit trail. */
  source: 'manual' | 'scheduled';
  /** Set only when testing currently-typed-but-unsaved values (see lib/testOverrides.ts); never set by the scheduler. */
  testToken?: string;
  log: FastifyBaseLogger;
}

/** What the check proved about the connection:
 * - 'healthy' / 'credential_problem': a real answer about the stored
 *   credentials — persisted as status 'active' / 'error'.
 * - 'check_unavailable': the check itself couldn't run (collector down,
 *   provider timeout/throttling, Cirrus-internal failure). Says nothing
 *   about the credentials, so the stored status is left alone — otherwise a
 *   collector outage would flip every connection to 'error' and drop all of
 *   their VMs from the inventory (the aggregator only fetches 'active'). */
export type CheckVerdict = 'healthy' | 'credential_problem' | 'check_unavailable';

export interface RunConnectionCheckResult {
  success: boolean;
  verdict: CheckVerdict;
  message: string;
  code?: CollectorTestOutcome['code'];
}

// Single source of truth for "run one connection's test against its
// collector, persist what it proved, and write the audit entry." Used by
// both the manual POST /connections/:id/test route and the periodic
// scheduler (scheduler.ts) so the two paths can't drift apart.
export async function runConnectionCheck(
  conn: ConnectionRow,
  opts: RunConnectionCheckOptions,
): Promise<RunConnectionCheckResult> {
  const outcome = await testConnectionViaCollector(conn.provider, conn.id, opts.testToken);
  const verdict: CheckVerdict = outcome.ok
    ? 'healthy'
    : outcome.code && isCredentialProblem(outcome.code)
      ? 'credential_problem'
      : 'check_unavailable';
  const message =
    outcome.message || (verdict === 'credential_problem' ? FAILURE_MSG[conn.provider] : 'The check could not be completed.');
  const unsaved = Boolean(opts.testToken);

  if (!outcome.ok) {
    opts.log.warn(
      { connectionId: conn.id, provider: conn.provider, code: outcome.code, verdict, detail: outcome.detail, unsaved },
      'connection check failed',
    );
  }

  // A test of typed-but-unsaved values says nothing about the *stored*
  // credentials — persisting its result would mark a working connection
  // broken (and hide its VMs) just because an Admin tried a wrong value and
  // then cancelled the edit.
  if (!unsaved && verdict !== 'check_unavailable') {
    await db
      .update(cloudConnections)
      .set({
        status: verdict === 'healthy' ? 'active' : 'error',
        lastCheckedAt: new Date(),
        lastCheckMessage: message,
        updatedAt: new Date(),
      })
      .where(eq(cloudConnections.id, conn.id));
  }

  await writeAudit({
    actorUserId: opts.actorUserId ?? null,
    action: 'connection_test',
    targetType: 'connection',
    targetId: conn.id,
    metadata: outcome.ok
      ? { result: 'success', source: opts.source, ...(unsaved ? { unsaved } : {}) }
      : { result: 'failure', code: outcome.code, verdict, source: opts.source, ...(unsaved ? { unsaved } : {}) },
  });

  connectionCheckTotal.inc({
    provider: conn.provider,
    source: opts.source,
    result: outcome.ok ? 'success' : (outcome.code ?? 'UPSTREAM_ERROR'),
  });

  return { success: outcome.ok, verdict, message, code: outcome.code };
}
