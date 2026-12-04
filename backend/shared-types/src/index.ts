// Mirrors frontend/src/types.ts exactly for the public (BFF-facing) shapes.
// Do not let this drift from frontend/src/types.ts — it is the contract the
// later frontend-wiring step will fetch against.

export type ProviderId = 'aws' | 'gcp' | 'alibaba' | 'oci' | 'biznet';

export interface Provider {
  id: ProviderId;
  name: string;
  mono: string;
  color: string;
  bg: string;
  authLabel: string;
}

export interface Disk {
  label: string;
  sizeGB: number;
}

export type VmStatus = 'running' | 'stopped';

export interface Vm {
  id: string;
  name: string;
  provider: ProviderId;
  account: string;
  region: string;
  status: VmStatus;
  type: string;
  cpu: number;
  memory: number;
  disks: Disk[];
  privateIp: string;
  publicIp: string | null;
  launched: string; // "YYYY-MM-DD"
  /** True when this record is a last-known-good cache fallback served because
   * the provider's live fetch just failed (collector down/timed out/etc.). */
  stale?: boolean;
  /** When the data shown for a `stale` record was actually fetched (ISO
   * datetime) — the cache keeps it up to 24h, so its age is worth showing.
   * Set only together with `stale`. */
  lastUpdated?: string;
  /** Sub-service within `provider` — e.g. AWS's `'lightsail'` vs. plain EC2
   * (omitted). Omitted for every other case today. */
  service?: string;
}

/** Every error code a collector's /instances or /test can report for one
 * connection, and that rbac/aggregator pass on. Anything else a collector
 * sends (e.g. its own UNAUTHORIZED for a misconfigured internal secret) is
 * normalized to UPSTREAM_ERROR by toCollectorErrorCode — callers never see
 * a code outside this list.
 * - AUTH_FAILED: the provider rejected the credentials themselves.
 * - PERMISSION_DENIED: credentials valid, but missing a required permission.
 * - TIMEOUT / RATE_LIMITED / NOT_FOUND / UPSTREAM_ERROR: not the stored
 *   credentials' fault (slow provider, throttling, connection deleted
 *   meanwhile, provider or Cirrus-internal failure). */
export const COLLECTOR_ERROR_CODES = [
  'AUTH_FAILED',
  'PERMISSION_DENIED',
  'TIMEOUT',
  'RATE_LIMITED',
  'NOT_FOUND',
  'UPSTREAM_ERROR',
] as const;
export type CollectorErrorCode = (typeof COLLECTOR_ERROR_CODES)[number];

export function toCollectorErrorCode(code: unknown): CollectorErrorCode {
  return (COLLECTOR_ERROR_CODES as readonly unknown[]).includes(code) ? (code as CollectorErrorCode) : 'UPSTREAM_ERROR';
}

/** The two codes that mean the stored credentials/IAM setup need an Admin's
 * attention — the only failures that should mark a connection broken. */
export function isCredentialProblem(code: CollectorErrorCode): boolean {
  return code === 'AUTH_FAILED' || code === 'PERMISSION_DENIED';
}

/** One provider/connection's fetch failure, from `GET /api/vms`'s `errors` array. */
export interface VmFetchError {
  provider: ProviderId;
  connectionId: string;
  message: string;
  code: CollectorErrorCode | 'INTERNAL_ERROR';
}

/** One frame of the NDJSON stream `GET /api/vms` and `POST /api/vms/refresh`
 * send, so the Inventory screen can render each connection's VMs as soon as
 * that connection's fetch settles instead of waiting for every provider. */
export type VmStreamFrame =
  | { type: 'start'; connectionIds: string[] }
  // One connection's VMs. Sent once, or — when only an older cached copy
  // exists — twice: first with `revalidating: true` (the cached copy, shown
  // immediately while it is refetched), then a final frame without it.
  // `fetchedAt` (ISO) is when the data in this frame was fetched.
  | {
      type: 'connection';
      provider: ProviderId;
      connectionId: string;
      vms: Vm[];
      error?: VmFetchError;
      fetchedAt?: string;
      revalidating?: boolean;
    }
  | { type: 'done'; refreshedAt: string }
  // Terminal: the stream itself failed (bff couldn't reach the aggregator,
  // or the stream was cut off before `done`). Consumers must treat it as a
  // failed load — never as an empty but successful refresh. `ref` is the
  // request id prefix to show the user.
  | { type: 'error'; code: string; message: string; ref?: string }
  // Sent periodically while a fetch is still in flight — no state to apply,
  // just proof the connection is alive (helps any idle-timeout-based
  // buffering intermediary between the server and the client flush sooner).
  | { type: 'ping' };

export type ConnectionStatus = 'active' | 'error' | 'expired' | 'pending';

export interface Connection {
  id: string;
  provider: ProviderId;
  account: string;
  identifier: string;
  status: ConnectionStatus;
  lastChecked: string; // ISO timestamp (frontend formats to relative time)
  addedBy: string;
  /** Non-secret field values only — secret fields (FieldDef.secret) live in Vault and are never sent to the client. */
  config: Record<string, unknown>;
}

export type Role = 'admin' | 'viewer';

export interface User {
  id: string;
  name: string;
  email: string;
  role: Role;
  accounts: string[];
  /** Connection ids backing `accounts` ([] for admin, meaning "all"). */
  connectionIds: string[];
  lastLogin: string; // ISO timestamp or "Never"
  status?: 'pending';
}

export type FieldKind = 'text' | 'textarea' | 'generated';

export interface FieldDef {
  key: string;
  label: string;
  placeholder?: string;
  kind: FieldKind;
  value?: string;
  caption?: string;
  /** True for fields that must be routed to Vault (not Postgres) on the
   * backend — e.g. OCI's privateKey/passphrase, Biznet's xToken, AWS's
   * secretAccessKey. Absent or false for non-secret identifiers (accessKeyId,
   * projectId, etc.). */
  secret?: boolean;
  /** True if the field may be left blank — e.g. OCI's passphrase. Absent or
   * false means the field is required. */
  optional?: boolean;
}

// ---------------------------------------------------------------------------
// Internal wire formats — NOT part of the frontend contract above.
// Collector <-> Aggregator, and RBAC's internal-only endpoints.
// ---------------------------------------------------------------------------

/** Raw per-instance shape returned by a Go Provider Collector's GET /instances. */
export interface CollectorInstance {
  id: string;
  name: string;
  region: string;
  status: 'running' | 'stopped' | 'terminated';
  instanceType: string;
  cpu: number;
  memoryGB: number;
  disks: Disk[];
  privateIp: string;
  publicIp: string | null;
  launchedAt: string; // ISO datetime
  /** Sub-service within the provider — e.g. AWS's `'lightsail'` vs. plain
   * EC2 (omitted). Omitted for every other case today. */
  service?: string;
}

export interface CollectorInstancesResponse {
  connectionId: string;
  provider: ProviderId;
  fetchedAt: string; // ISO datetime
  instances: CollectorInstance[];
}

/** RBAC's internal-only "who do we need to fetch inventory for" listing. */
export interface ActiveConnection {
  connectionId: string;
  provider: ProviderId;
  account: string;
}

/** RBAC's internal-only single-connection lookup — a collector's only path
 * to a connection's provider-specific config (accessKeyId/secretAccessKey,
 * projectId/poolId/providerId/saEmail, ...). Never routed
 * through the Aggregator. */
export interface ConnectionConfigResponse {
  connectionId: string;
  provider: ProviderId;
  account: string;
  identifier: string;
  status: ConnectionStatus;
  config: Record<string, unknown>;
}

/** Identity claims carried by the internal session JWT minted by the Auth Service. */
export interface SessionClaims {
  sub: string; // == oid
  oid: string;
  tid: string;
  name: string;
  preferred_username: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
  jti: string;
}

export interface AuthenticatedUser {
  id: string;
  name: string;
  email: string;
  role: Role;
  /** Display labels, e.g. "AWS – prod-infra-01" (or ["All accounts"] for admin). */
  accounts: string[];
  /** Permission scope for filtering: connection ids this user can see ([] for admin, meaning "all"). */
  connectionIds: string[];
}

/** Small global (not per-provider/per-connection) app config the frontend
 * needs to render accurately — e.g. so the Connections screen's "re-validated
 * automatically" copy reflects RBAC's real HEALTH_CHECK_INTERVAL_SECONDS
 * instead of a hardcoded guess. */
export interface AppConfig {
  healthCheckIntervalSeconds: number;
}
