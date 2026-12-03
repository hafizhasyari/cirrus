import type {
  AppConfig,
  AuthenticatedUser,
  CollectorErrorCode,
  Connection,
  ProviderId,
  ProviderWithFieldDefs,
  Role,
  User,
  VmStreamFrame,
} from '../types';

export class ApiError extends Error {
  status: number;
  code: string;
  /** Short prefix of the response's X-Request-Id — shown to the user as
   * "Ref" so a screenshot maps to the backend log line (grep the prefix). */
  ref?: string;

  constructor(status: number, code: string, message: string, ref?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.ref = ref;
  }
}

/** fetch() itself failed — the browser couldn't reach Cirrus at all
 * (offline, DNS, connection refused). Distinct from ApiError (Cirrus
 * answered with an error) and from a plain TypeError bug in app code. */
export class NetworkError extends Error {}

/** Dispatched on window when a request 401s mid-session — useCirrusApp
 * listens and sends the user back to the login screen. */
export const SESSION_EXPIRED_EVENT = 'cirrus:session-expired';

async function fetchOrNetworkError(input: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new NetworkError(String(err));
  }
}

async function apiErrorFrom(res: Response, path: string): Promise<ApiError> {
  // /auth/me 401ing is the normal "not signed in yet" answer at bootstrap,
  // not an expired session.
  if (res.status === 401 && path !== '/auth/me') window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
  const body = await res.json().catch(() => null);
  const ref = res.headers.get('x-request-id')?.slice(0, 8) || undefined;
  return new ApiError(res.status, body?.error?.code ?? 'UNKNOWN', body?.error?.message ?? res.statusText, ref);
}

// Double-submit CSRF cookie set alongside the session cookie by auth's
// setSessionCookies() — deliberately not httpOnly so this can read it and
// echo it back as X-CSRF-Token; bff's plugins/csrf.ts checks the two match.
function getCsrfToken(): string | null {
  const match = document.cookie.match(/(?:^|; )cirrus_csrf=([^;]*)/);
  return match ? decodeURIComponent(match[1]) : null;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // Only set content-type when there's an actual body — Fastify's JSON body
  // parser 400s on an empty body when this header is present (affects the
  // no-body POSTs like /api/vms/refresh and /auth/logout).
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string> | undefined) };
  if (init?.body !== undefined && headers['content-type'] === undefined) {
    headers['content-type'] = 'application/json';
  }
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    const csrfToken = getCsrfToken();
    if (csrfToken) headers['x-csrf-token'] = csrfToken;
  }

  const res = await fetchOrNetworkError(path, { ...init, credentials: 'same-origin', headers });

  if (!res.ok) throw await apiErrorFrom(res, path);

  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export const getMe = () => request<AuthenticatedUser>('/auth/me');
export const logout = () => request<{ ok: boolean }>('/auth/logout', { method: 'POST' });

/** Reads the BFF's NDJSON stream (one JSON frame per line) and invokes
 * `onFrame` for each as it arrives, instead of buffering the whole body —
 * lets the Inventory screen render each connection's VMs as soon as that
 * connection's fetch settles rather than waiting for every provider. */
async function streamVms(
  path: '/api/vms' | '/api/vms/refresh',
  onFrame: (frame: VmStreamFrame) => void,
  signal?: AbortSignal,
): Promise<void> {
  const isRefresh = path.endsWith('/refresh');
  const csrfToken = isRefresh ? getCsrfToken() : null;
  const res = await fetchOrNetworkError(path, {
    method: isRefresh ? 'POST' : 'GET',
    credentials: 'same-origin',
    headers: csrfToken ? { 'x-csrf-token': csrfToken } : undefined,
    signal,
  });
  if (!res.ok) throw await apiErrorFrom(res, path);
  if (!res.body) throw new ApiError(res.status, 'UNKNOWN', 'Empty response from Cirrus', res.headers.get('x-request-id')?.slice(0, 8));

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line) onFrame(JSON.parse(line) as VmStreamFrame);
    }
  }
  const rest = buffer.trim();
  if (rest) onFrame(JSON.parse(rest) as VmStreamFrame);
}

export const getVmsStream = (onFrame: (frame: VmStreamFrame) => void, signal?: AbortSignal) =>
  streamVms('/api/vms', onFrame, signal);
export const refreshVmsStream = (onFrame: (frame: VmStreamFrame) => void) => streamVms('/api/vms/refresh', onFrame);

export const getProviders = (includeFieldDefs = true) =>
  request<ProviderWithFieldDefs[]>(`/api/providers?includeFieldDefs=${includeFieldDefs}`);

export const getConfig = () => request<AppConfig>('/api/config');

export const getConnections = () => request<Connection[]>('/api/connections');

export const createConnection = (body: {
  provider: ProviderId;
  account: string;
  identifier: string;
  config?: Record<string, unknown>;
}) => request<Connection>('/api/connections', { method: 'POST', body: JSON.stringify(body) });

export const updateConnection = (
  id: string,
  body: Partial<{ account: string; identifier: string; config: Record<string, unknown> }>,
) => request<Connection>(`/api/connections/${id}`, { method: 'PATCH', body: JSON.stringify(body) });

export const deleteConnection = (id: string) => request<void>(`/api/connections/${id}`, { method: 'DELETE' });

export const testConnection = (id: string, config?: Record<string, unknown>) =>
  request<{ result: 'success' } | { result: 'failure'; code?: CollectorErrorCode; message: string }>(`/api/connections/${id}/test`, {
    method: 'POST',
    ...(config ? { body: JSON.stringify({ config }) } : {}),
  });

export const getUsers = () => request<User[]>('/api/users');

export const createUser = (body: { name: string; email: string; role: Role; accountConnectionIds?: string[] }) =>
  request<User>('/api/users', { method: 'POST', body: JSON.stringify(body) });

export const updateUser = (
  id: string,
  body: Partial<{ name: string; email: string; role: Role; accountConnectionIds: string[] }>,
) => request<User>(`/api/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) });

export const deleteUser = (id: string) => request<void>(`/api/users/${id}`, { method: 'DELETE' });
