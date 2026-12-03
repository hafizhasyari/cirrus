import { toCollectorErrorCode, type CollectorErrorCode, type ProviderId } from '@cirrus/shared-types';
import { PROVIDERS } from '../data/providers.js';
import { COLLECTOR_URLS, env } from '../env.js';
import { requestIdStorage } from './requestContext.js';

// Plain fetch against a collector's lightweight GET /test — no client
// library, matching this codebase's existing pattern for all inter-service
// calls (see lib/vault.ts). Mirrors the Aggregator's own collector-calling
// shape (cache/lock.ts's fetchFromCollector: AbortController + timeout).
const TEST_COLLECTOR_TIMEOUT_MS = 15_000;

export interface CollectorTestOutcome {
  ok: boolean;
  code?: CollectorErrorCode;
  /** Admin-visible: persisted to last_check_message and shown in the UI. */
  message: string;
  /** Operator-only detail (raw transport error, collector status) for the
   * caller to log — never persisted or shown. */
  detail?: string;
}

interface TestResultBody {
  message?: string;
}

interface ErrorResponseBody {
  error?: { code?: string; message?: string };
}

function providerName(provider: ProviderId): string {
  return PROVIDERS.find((p) => p.id === provider)?.name ?? provider;
}

/**
 * Calls a provider's collector `/test` endpoint for a real, provider-specific
 * validation of one connection's credentials — PRD §7.3's "cheapest
 * authenticated call" per provider, not the full inventory fetch.
 *
 * Messages only carry the collector's own text where it describes the
 * provider's answer (credentials rejected, permission missing, provider
 * error); a failure inside Cirrus itself gets a fixed message, with the raw
 * cause in `detail` for the log.
 */
export async function testConnectionViaCollector(
  provider: ProviderId,
  connectionId: string,
  testToken?: string,
): Promise<CollectorTestOutcome> {
  const baseUrl = COLLECTOR_URLS[provider];
  const name = providerName(provider);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TEST_COLLECTOR_TIMEOUT_MS);

  let res: Response;
  try {
    const reqId = requestIdStorage.getStore();
    const url = `${baseUrl}/test?connectionId=${encodeURIComponent(connectionId)}${testToken ? `&testToken=${encodeURIComponent(testToken)}` : ''}`;
    res = await fetch(url, {
      signal: controller.signal,
      headers: {
        ...(reqId ? { 'x-request-id': reqId } : {}),
        'x-internal-secret': env.internalSharedSecret,
      },
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, code: 'TIMEOUT', message: `The ${name} check didn't finish in time. Try again in a moment.` };
    }
    return {
      ok: false,
      code: 'UPSTREAM_ERROR',
      message: `Cirrus couldn't reach its ${name} collector service. Try again in a moment.`,
      detail: String(err),
    };
  } finally {
    clearTimeout(timeout);
  }

  if (res.ok) {
    const body = (await res.json().catch(() => null)) as TestResultBody | null;
    return { ok: true, message: body?.message ?? 'ok' };
  }

  const body = (await res.json().catch(() => null)) as ErrorResponseBody | null;
  const rawCode = body?.error?.code;
  const code = toCollectorErrorCode(rawCode);
  const detail = `collector ${provider} responded ${res.status} ${rawCode ?? ''}: ${body?.error?.message ?? ''}`;

  // A code outside the shared list (e.g. the collector's own UNAUTHORIZED
  // when rbac's internal secret is misconfigured) is Cirrus plumbing.
  if (rawCode !== code) {
    return { ok: false, code, message: `Cirrus's ${name} collector couldn't run the check (internal configuration problem).`, detail };
  }
  switch (code) {
    case 'TIMEOUT':
      return { ok: false, code, message: `${name} didn't respond in time. Try again in a moment.`, detail };
    case 'RATE_LIMITED':
      return { ok: false, code, message: `Too many ${name} checks at once. Try again in a moment.`, detail };
    case 'NOT_FOUND':
      return { ok: false, code, message: 'This connection no longer exists.', detail };
    default:
      // AUTH_FAILED / PERMISSION_DENIED / UPSTREAM_ERROR: the collector's
      // message is the provider's own (already sanitized) reason.
      return { ok: false, code, message: body?.error?.message || `${name} returned an error.`, detail };
  }
}
