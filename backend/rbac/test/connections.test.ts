import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startInfra, stopInfra, TEST_INTERNAL_SHARED_SECRET, type Infra } from './setup.js';

let infra: Infra;
let app: FastifyInstance;
let readSecret: (path: string) => Promise<Record<string, unknown> | null>;
let pool: { end: () => Promise<void> };

const HEADERS = { 'x-internal-secret': TEST_INTERNAL_SHARED_SECRET };
// GET /internal/connections/:id additionally requires the calling
// collector's own identity since the F2 pentest fix (routes/internal.ts) —
// matches setup.ts's dummy COLLECTOR_SECRET_AWS.
const AWS_COLLECTOR_HEADERS = { ...HEADERS, 'x-collector-provider': 'aws', 'x-collector-secret': 'test-collector-secret-aws' };

beforeAll(async () => {
  infra = await startInfra();
  // Dynamic imports, deliberately after startInfra() has set DATABASE_URL/
  // VAULT_ADDR/VAULT_TOKEN — env.ts throws synchronously at import time if
  // these aren't set yet, and db/client.ts's pool is a module-level
  // singleton built from env.databaseUrl at that same import time.
  ({ readSecret } = await import('../src/lib/vault.js'));
  ({ pool } = await import('../src/db/client.js'));
  const { buildApp } = await import('../src/server.js');
  app = await buildApp();
}, 120_000);

afterAll(async () => {
  await app.close();
  await pool.end();
  await stopInfra(infra);
}, 120_000);

describe('connection CRUD + Postgres/Vault config split', () => {
  it('splits secret fields into Vault and keeps only non-secret fields in the Postgres-backed response', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/connections',
      headers: HEADERS,
      payload: {
        provider: 'aws',
        account: 'test-account',
        identifier: 'test-identifier',
        config: { accessKeyId: 'AKIAFAKEEXAMPLE', secretAccessKey: 'shh-its-a-secret' },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    expect(created.config).toEqual({ accessKeyId: 'AKIAFAKEEXAMPLE' });
    expect(created.config.secretAccessKey).toBeUndefined();

    // Vault holds the secret field, keyed by the connection's own id.
    const secret = await readSecret(`cirrus/connections/${created.id}`);
    expect(secret).toEqual({ secretAccessKey: 'shh-its-a-secret' });

    // The collector-facing internal endpoint transparently merges Vault's
    // secret back into config — this is the one place the full credential
    // set is ever reassembled.
    const internalRes = await app.inject({ method: 'GET', url: `/internal/connections/${created.id}`, headers: AWS_COLLECTOR_HEADERS });
    expect(internalRes.statusCode).toBe(200);
    expect(internalRes.json().config).toEqual({ accessKeyId: 'AKIAFAKEEXAMPLE', secretAccessKey: 'shh-its-a-secret' });

    // F2 pentest fix: a different provider's collector — even with a valid
    // X-Internal-Secret — can't read this (aws) connection's config.
    const wrongProviderRes = await app.inject({
      method: 'GET',
      url: `/internal/connections/${created.id}`,
      headers: { ...HEADERS, 'x-collector-provider': 'gcp', 'x-collector-secret': 'test-collector-secret-gcp' },
    });
    expect(wrongProviderRes.statusCode).toBe(403);
    expect(wrongProviderRes.json().error.code).toBe('PROVIDER_MISMATCH');

    // A valid X-Internal-Secret alone, with no collector identity at all,
    // is no longer sufficient for this specific route.
    const noCollectorHeadersRes = await app.inject({ method: 'GET', url: `/internal/connections/${created.id}`, headers: HEADERS });
    expect(noCollectorHeadersRes.statusCode).toBe(401);

    // The plain (non-internal) list/get response never leaks the secret.
    const listRes = await app.inject({ method: 'GET', url: '/connections', headers: HEADERS });
    const listed = listRes.json().find((c: { id: string }) => c.id === created.id);
    expect(listed.config).toEqual({ accessKeyId: 'AKIAFAKEEXAMPLE' });

    // Update re-applies the same split against the new value.
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/connections/${created.id}`,
      headers: HEADERS,
      payload: { config: { accessKeyId: 'AKIAFAKEEXAMPLE', secretAccessKey: 'a-different-secret' } },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().config).toEqual({ accessKeyId: 'AKIAFAKEEXAMPLE' });
    expect(await readSecret(`cirrus/connections/${created.id}`)).toEqual({ secretAccessKey: 'a-different-secret' });

    // Delete cleans up the Vault secret, not just the Postgres row.
    const deleteRes = await app.inject({ method: 'DELETE', url: `/connections/${created.id}`, headers: HEADERS });
    expect(deleteRes.statusCode).toBe(204);
    expect(await readSecret(`cirrus/connections/${created.id}`)).toBeNull();

    const afterDeleteInternalRes = await app.inject({ method: 'GET', url: `/internal/connections/${created.id}`, headers: AWS_COLLECTOR_HEADERS });
    expect(afterDeleteInternalRes.statusCode).toBe(404);
  });

  it('requires the internal shared secret header', async () => {
    const res = await app.inject({ method: 'GET', url: '/connections' });
    expect(res.statusCode).toBe(401);
  });
});

describe('error mapping for client-triggerable database and Vault failures', () => {
  /** Makes every fetch to Vault fail as if Vault were unreachable, leaving
   * Postgres (TCP, not fetch) untouched. */
  function breakVault() {
    const realFetch = globalThis.fetch;
    return vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(process.env.VAULT_ADDR!)) return Promise.reject(new TypeError('fetch failed'));
      return realFetch(input, init);
    });
  }

  async function createAwsConnection(account: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/connections',
      headers: HEADERS,
      payload: { provider: 'aws', account, identifier: account, config: { accessKeyId: 'AKIA', secretAccessKey: 's' } },
    });
    return res;
  }

  it('maps a duplicate email on user update to 409 CONFLICT, not 500', async () => {
    const a = await app.inject({ method: 'POST', url: '/users', headers: HEADERS, payload: { name: 'A', email: 'dup-a@example.com', role: 'viewer' } });
    const b = await app.inject({ method: 'POST', url: '/users', headers: HEADERS, payload: { name: 'B', email: 'dup-b@example.com', role: 'viewer' } });
    const res = await app.inject({ method: 'PATCH', url: `/users/${b.json().id}`, headers: HEADERS, payload: { email: 'DUP-A@example.com' } });
    expect(a.statusCode).toBe(201);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({ code: 'CONFLICT', message: 'A user with this email already exists.' });
  });

  it('maps a non-UUID id to 404 NOT_FOUND, not 500', async () => {
    const res = await app.inject({ method: 'DELETE', url: '/users/not-a-uuid', headers: HEADERS });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('rejects an assignment to a nonexistent connection without leaving a half-created user', async () => {
    const payload = { name: 'C', email: 'fk-user@example.com', role: 'viewer', accountConnectionIds: ['00000000-0000-4000-8000-000000000000'] };
    const res = await app.inject({ method: 'POST', url: '/users', headers: HEADERS, payload });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');

    // Rolled back: retrying with a valid payload succeeds instead of 409ing.
    const retry = await app.inject({ method: 'POST', url: '/users', headers: HEADERS, payload: { ...payload, accountConnectionIds: [] } });
    expect(retry.statusCode).toBe(201);
  });

  it('rolls the connection row back and answers 503 when Vault is down on create', async () => {
    const spy = breakVault();
    try {
      const res = await createAwsConnection('vault-down-create');
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('SECRET_STORE_UNAVAILABLE');
    } finally {
      spy.mockRestore();
    }
    const list = (await app.inject({ method: 'GET', url: '/connections', headers: HEADERS })).json();
    expect(list.some((c: { account: string }) => c.account === 'vault-down-create')).toBe(false);
  });

  it('keeps the connection row when Vault is down on delete, so the delete can be retried', async () => {
    const created = (await createAwsConnection('vault-down-delete')).json();
    const spy = breakVault();
    try {
      const res = await app.inject({ method: 'DELETE', url: `/connections/${created.id}`, headers: HEADERS });
      expect(res.statusCode).toBe(503);
    } finally {
      spy.mockRestore();
    }
    const retry = await app.inject({ method: 'DELETE', url: `/connections/${created.id}`, headers: HEADERS });
    expect(retry.statusCode).toBe(204);
    expect(await readSecret(`cirrus/connections/${created.id}`)).toBeNull();
  });
});

describe('connection checks only persist verdicts about the stored credentials', () => {
  /** Answers the aws collector's /test with the given envelope; everything
   * else (Vault) goes through untouched. */1
  function stubAwsCollector(status: number, body: unknown) {
    const realFetch = globalThis.fetch;
    return vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(process.env.AWS_COLLECTOR_URL!)) {
        return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
      }
      return realFetch(input, init);
    });
  }

  async function newConnection(account: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/connections',
      headers: HEADERS,
      payload: { provider: 'aws', account, identifier: account, config: { accessKeyId: 'AKIA', secretAccessKey: 's' } },
    });
    return res.json() as { id: string };
  }

  async function statusOf(id: string) {
    const list = (await app.inject({ method: 'GET', url: '/connections', headers: HEADERS })).json();
    return list.find((c: { id: string }) => c.id === id) as { status: string; lastChecked: string };
  }

  it('leaves the status alone when the collector is unreachable, with a Cirrus-side message', async () => {
    const { id } = await newConnection('check-collector-down');
    // AWS_COLLECTOR_URL points at an unresolvable host in setup.ts.
    const res = await app.inject({ method: 'POST', url: `/connections/${id}/test`, headers: HEADERS });
    expect(res.json()).toMatchObject({ result: 'failure', code: 'UPSTREAM_ERROR' });
    expect(res.json().message).toMatch(/couldn't reach its AWS collector/);
    expect(res.json().message).not.toMatch(/TypeError|fetch failed/);
    expect(await statusOf(id)).toMatchObject({ status: 'pending', lastChecked: 'never' });
  });

  it('marks the connection as error when the provider rejects the credentials', async () => {
    const { id } = await newConnection('check-auth-failed');
    const spy = stubAwsCollector(502, { error: { code: 'AUTH_FAILED', message: 'credentials rejected: InvalidClientTokenId' } });
    try {
      const res = await app.inject({ method: 'POST', url: `/connections/${id}/test`, headers: HEADERS });
      expect(res.json()).toMatchObject({ result: 'failure', code: 'AUTH_FAILED', message: 'credentials rejected: InvalidClientTokenId' });
    } finally {
      spy.mockRestore();
    }
    expect((await statusOf(id)).status).toBe('error');
  });

  it('does not persist the result of testing typed-but-unsaved values', async () => {
    const { id } = await newConnection('check-unsaved');
    const spy = stubAwsCollector(502, { error: { code: 'AUTH_FAILED', message: 'credentials rejected' } });
    try {
      await app.inject({
        method: 'POST',
        url: `/connections/${id}/test`,
        headers: HEADERS,
        payload: { config: { accessKeyId: 'AKIA', secretAccessKey: 'typo' } },
      });
    } finally {
      spy.mockRestore();
    }
    expect(await statusOf(id)).toMatchObject({ status: 'pending', lastChecked: 'never' });
  });

  it("normalizes the collector's own UNAUTHORIZED into a Cirrus-side error, never AUTH_FAILED", async () => {
    const { id } = await newConnection('check-collector-unauthorized');
    const spy = stubAwsCollector(401, { error: { code: 'UNAUTHORIZED', message: 'missing or invalid X-Internal-Secret' } });
    try {
      const res = await app.inject({ method: 'POST', url: `/connections/${id}/test`, headers: HEADERS });
      expect(res.json().code).toBe('UPSTREAM_ERROR');
      expect(res.json().message).not.toMatch(/X-Internal-Secret/);
    } finally {
      spy.mockRestore();
    }
    expect((await statusOf(id)).status).toBe('pending');
  });

  it('refuses to serve a connection config whose Vault secret has gone missing', async () => {
    const { id } = await newConnection('check-secret-missing');
    const { deleteSecret } = await import('../src/lib/vault.js');
    await deleteSecret(`cirrus/connections/${id}`);
    const res = await app.inject({ method: 'GET', url: `/internal/connections/${id}`, headers: AWS_COLLECTOR_HEADERS });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('SECRET_UNAVAILABLE');
  });
});
