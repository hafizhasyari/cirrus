import type { FastifyReply } from 'fastify';
import type { AppConfig, AuthenticatedUser, Connection, Provider, User } from '@cirrus/shared-types';
import { env } from '../env.js';
import { requestIdStorage } from '../lib/requestContext.js';
import { fromBadStatus, fromFetchFailure, isRelayableRbacStatus } from '../lib/upstreamError.js';

// Above rbac's own slowest path: POST /connections/:id/test waits up to
// 10s on a collector's /test before answering.
const RBAC_TIMEOUT_MS = 20_000;

async function rbacFetch(path: string, init?: RequestInit & { actorUserId?: string | null }): Promise<Response> {
  const reqId = requestIdStorage.getStore();
  const headers: Record<string, string> = {
    'x-internal-secret': env.internalSharedSecret,
    ...(reqId ? { 'x-request-id': reqId } : {}),
    ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (init?.actorUserId) headers['x-actor-user-id'] = init.actorUserId;

  try {
    return await fetch(`${env.rbacUrl}${path}`, { ...init, headers, signal: AbortSignal.timeout(RBAC_TIMEOUT_MS) });
  } catch (err) {
    throw fromFetchFailure(`rbac ${path}`, err);
  }
}

/** Relays an rbac response on a passthrough route: rbac's user-facing 4xx
 * domain errors go through untouched; anything that's rbac's (or bff's own
 * configuration's) fault becomes an UpstreamError — see isRelayableRbacStatus. */
export async function relayRbacResponse(reply: FastifyReply, res: Response): Promise<unknown> {
  if (!isRelayableRbacStatus(res.status)) throw fromBadStatus('rbac', res.status);
  reply.code(res.status);
  if (res.status === 204) return undefined;
  return res.json();
}

export async function whoami(oid: string, tid: string): Promise<AuthenticatedUser | null> {
  const res = await rbacFetch(`/internal/whoami?oid=${encodeURIComponent(oid)}&tid=${encodeURIComponent(tid)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw fromBadStatus('rbac whoami', res.status);
  return (await res.json()) as AuthenticatedUser;
}

export async function listUsers(): Promise<User[]> {
  const res = await rbacFetch('/users');
  if (!res.ok) throw fromBadStatus('rbac list users', res.status);
  return (await res.json()) as User[];
}

export async function inviteUser(body: unknown, actorUserId: string): Promise<Response> {
  return rbacFetch('/users', { method: 'POST', body: JSON.stringify(body), actorUserId });
}

export async function updateUser(id: string, body: unknown, actorUserId: string): Promise<Response> {
  return rbacFetch(`/users/${id}`, { method: 'PATCH', body: JSON.stringify(body), actorUserId });
}

export async function deleteUser(id: string, actorUserId: string): Promise<Response> {
  return rbacFetch(`/users/${id}`, { method: 'DELETE', actorUserId });
}

export async function listConnections(): Promise<Connection[]> {
  const res = await rbacFetch('/connections');
  if (!res.ok) throw fromBadStatus('rbac list connections', res.status);
  return (await res.json()) as Connection[];
}

export async function createConnection(body: unknown, actorUserId: string): Promise<Response> {
  return rbacFetch('/connections', { method: 'POST', body: JSON.stringify(body), actorUserId });
}

export async function updateConnection(id: string, body: unknown, actorUserId: string): Promise<Response> {
  return rbacFetch(`/connections/${id}`, { method: 'PATCH', body: JSON.stringify(body), actorUserId });
}

export async function deleteConnection(id: string, actorUserId: string): Promise<Response> {
  return rbacFetch(`/connections/${id}`, { method: 'DELETE', actorUserId });
}

export async function testConnection(id: string, body: unknown, actorUserId: string): Promise<Response> {
  return rbacFetch(`/connections/${id}/test`, { method: 'POST', body: JSON.stringify(body ?? {}), actorUserId });
}

export async function listProviders(includeFieldDefs: boolean): Promise<Provider[]> {
  const res = await rbacFetch(`/providers${includeFieldDefs ? '?includeFieldDefs=true' : ''}`);
  if (!res.ok) throw fromBadStatus('rbac list providers', res.status);
  return (await res.json()) as Provider[];
}

export async function getAppConfig(): Promise<AppConfig> {
  const res = await rbacFetch('/config');
  if (!res.ok) throw fromBadStatus('rbac get config', res.status);
  return (await res.json()) as AppConfig;
}
