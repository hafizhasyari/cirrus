import { env } from '../env.js';
import { requestIdStorage } from './requestContext.js';

// Plain fetch against Vault's KV v2 HTTP API — no client library, matching
// this codebase's existing pattern of plain fetch for all inter-service
// calls. RBAC is the sole Vault client in this stack; collectors never talk
// to Vault directly (see routes/internal.ts, which merges secrets in
// transparently before returning a connection's config).

/** Vault unreachable or failing. Carries operator detail in `message` (for
 * the log only) — server.ts's error handler answers 503 with a fixed safe
 * message instead of a generic INTERNAL_ERROR, so a Vault outage reads as
 * "try again shortly", not as an rbac bug. */
export class VaultError extends Error {
  readonly statusCode = 503;
  readonly code = 'SECRET_STORE_UNAVAILABLE';
  constructor(detail: string, options?: { cause?: unknown }) {
    super(detail, options);
    this.name = 'VaultError';
  }
}

export const VAULT_PUBLIC_MESSAGE = "Cirrus couldn't reach its credential store. Try again in a moment.";

const VAULT_TIMEOUT_MS = 10_000;

async function vaultFetch(path: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(`${env.vaultAddr}${path}`, { ...init, headers: headers(), signal: AbortSignal.timeout(VAULT_TIMEOUT_MS) });
  } catch (err) {
    throw new VaultError(`vault: ${init.method} ${path} unreachable`, { cause: err });
  }
}

function headers(): Record<string, string> {
  const reqId = requestIdStorage.getStore();
  return {
    'X-Vault-Token': env.vaultToken,
    'Content-Type': 'application/json',
    ...(reqId ? { 'x-request-id': reqId } : {}),
  };
}

/** Writes (fully replaces) the secret at `path` under the default `secret/` KV v2 mount. */
export async function writeSecret(path: string, data: Record<string, unknown>): Promise<void> {
  const res = await vaultFetch(`/v1/secret/data/${path}`, { method: 'POST', body: JSON.stringify({ data }) });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new VaultError(`vault: writing secret at ${path} failed (${res.status}): ${body}`);
  }
}

/** Reads the secret at `path`, or returns null if it doesn't exist. */
export async function readSecret(path: string): Promise<Record<string, unknown> | null> {
  const res = await vaultFetch(`/v1/secret/data/${path}`, { method: 'GET' });
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new VaultError(`vault: reading secret at ${path} failed (${res.status}): ${body}`);
  }
  const json = (await res.json()) as { data?: { data?: Record<string, unknown> } };
  return json.data?.data ?? null;
}

/** Permanently destroys the secret (all versions + metadata) at `path`. */
export async function deleteSecret(path: string): Promise<void> {
  const res = await vaultFetch(`/v1/secret/metadata/${path}`, { method: 'DELETE' });
  if (!res.ok && res.status !== 404) {
    const body = await res.text().catch(() => '');
    throw new VaultError(`vault: deleting secret at ${path} failed (${res.status}): ${body}`);
  }
}
