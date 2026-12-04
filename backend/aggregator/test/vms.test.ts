import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startRedis } from './setup.js';
import type { StartedTestContainer } from 'testcontainers';
import type { VmStreamFrame } from '@cirrus/shared-types';

let redis: StartedTestContainer;
let app: FastifyInstance;
let baseUrl: string;

const RBAC_URL = 'http://rbac.test.invalid';
const AWS_COLLECTOR_URL = 'http://collector-aws.test.invalid';
const realFetch = globalThis.fetch;

function instance(id: string) {
  return {
    id,
    name: `vm-${id}`,
    region: 'us-east-1',
    status: 'running',
    instanceType: 't3.micro',
    cpu: 2,
    memoryGB: 4,
    disks: [],
    privateIp: '10.0.0.1',
    launchedAt: new Date().toISOString(),
  };
}

async function getFrames(): Promise<VmStreamFrame[]> {
  const res = await realFetch(`${baseUrl}/vms`, { headers: { 'x-internal-secret': 'test-internal-shared-secret' } });
  expect(res.status).toBe(200);
  return (await res.text())
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as VmStreamFrame)
    .filter((frame) => frame.type !== 'ping');
}

function connectionFrames(frames: VmStreamFrame[], connectionId: string) {
  return frames.filter((f): f is Extract<VmStreamFrame, { type: 'connection' }> => f.type === 'connection' && f.connectionId === connectionId);
}

/** Seeds a cache entry fetched `ageMs` ago, as fetchInstancesCached would have written it. */
async function seedCache(connectionId: string, ids: string[], ageMs: number) {
  const { redis: redisClient } = await import('../src/cache/redisClient.js');
  const fetchedAt = Date.now() - ageMs;
  await redisClient.set(`inventory:aws:${connectionId}`, JSON.stringify({ instances: ids.map(instance), fetchedAt }), { PX: 60_000 });
  return fetchedAt;
}

beforeAll(async () => {
  redis = await startRedis();

  process.env.RBAC_URL = RBAC_URL;
  process.env.INTERNAL_SHARED_SECRET = 'test-internal-shared-secret';
  process.env.AWS_COLLECTOR_URL = AWS_COLLECTOR_URL;
  process.env.GCP_COLLECTOR_URL = 'http://collector-gcp.test.invalid';
  process.env.ALIBABA_COLLECTOR_URL = 'http://collector-alibaba.test.invalid';
  process.env.OCI_COLLECTOR_URL = 'http://collector-oci.test.invalid';
  process.env.BIZNET_COLLECTOR_URL = 'http://collector-biznet.test.invalid';

  // globalThis.fetch is shared between the app code running in this same
  // process (rbacClient.ts/cache/lock.ts) and our own test client below —
  // so instead of a real network-layer mock, this stub inspects the target
  // URL and either returns a canned response (RBAC/collector calls) or
  // falls through to the real fetch (our own call to the real, ephemeral
  // aggregator server started further down).
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url === `${RBAC_URL}/internal/connections?status=active`) {
        return new Response(
          JSON.stringify([
            { connectionId: 'conn-ok', provider: 'aws', account: 'acct-ok' },
            { connectionId: 'conn-fail', provider: 'aws', account: 'acct-fail' },
          ]),
          { status: 200 },
        );
      }
      if (url === `${AWS_COLLECTOR_URL}/instances?connectionId=conn-ok`) {
        return new Response(
          JSON.stringify({
            connectionId: 'conn-ok',
            provider: 'aws',
            fetchedAt: new Date().toISOString(),
            instances: [
              {
                id: 'i-ok',
                name: 'test-vm',
                region: 'us-east-1',
                status: 'running',
                instanceType: 't3.micro',
                cpu: 2,
                memoryGB: 4,
                disks: [],
                privateIp: '10.0.0.1',
                launchedAt: new Date().toISOString(),
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === `${AWS_COLLECTOR_URL}/instances?connectionId=conn-slow-fail`) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return new Response(JSON.stringify({ error: { code: 'AUTH_FAILED', message: 'invalid credentials' } }), { status: 502 });
      }
      if (url === `${AWS_COLLECTOR_URL}/instances?connectionId=conn-slow-ok`) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return new Response(
          JSON.stringify({ connectionId: 'conn-slow-ok', provider: 'aws', fetchedAt: new Date().toISOString(), instances: [instance('i-slow')] }),
          { status: 200 },
        );
      }
      if (url === `${AWS_COLLECTOR_URL}/instances?connectionId=conn-unauth`) {
        return new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'missing or invalid X-Internal-Secret' } }), { status: 401 });
      }
      if (url === `${AWS_COLLECTOR_URL}/instances?connectionId=conn-fail`) {
        return new Response(JSON.stringify({ error: { code: 'AUTH_FAILED', message: 'invalid credentials' } }), { status: 401 });
      }

      return realFetch(input, init);
    }),
  );

  const { connectRedis } = await import('../src/cache/redisClient.js');
  await connectRedis();

  const { buildApp } = await import('../src/server.js');
  app = await buildApp();
  baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
}, 120_000);

afterAll(async () => {
  await app.close();
  const { redis: redisClient } = await import('../src/cache/redisClient.js');
  await redisClient.quit();
  await redis.stop();
  vi.unstubAllGlobals();
}, 120_000);

describe('GET /vms', () => {
  it('streams a start frame, one connection frame per connection (including a failing one), then done', async () => {
    const res = await realFetch(`${baseUrl}/vms`, { headers: { 'x-internal-secret': 'test-internal-shared-secret' } });
    expect(res.status).toBe(200);
    const text = await res.text();
    const frames = text
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as VmStreamFrame)
      .filter((frame) => frame.type !== 'ping');

    expect(frames[0]).toEqual({ type: 'start', connectionIds: ['conn-ok', 'conn-fail'] });
    expect(frames[frames.length - 1].type).toBe('done');

    const connectionFrames = frames.filter((f) => f.type === 'connection');
    expect(connectionFrames).toHaveLength(2);

    const ok = connectionFrames.find((f) => f.type === 'connection' && f.connectionId === 'conn-ok');
    expect(ok).toMatchObject({ type: 'connection', connectionId: 'conn-ok', vms: [{ id: 'i-ok', name: 'test-vm' }] });

    const failed = connectionFrames.find((f) => f.type === 'connection' && f.connectionId === 'conn-fail');
    expect(failed).toMatchObject({
      type: 'connection',
      connectionId: 'conn-fail',
      vms: [],
      error: { code: 'AUTH_FAILED' },
    });
  });
});

describe('fetchInstancesCached failure reporting', () => {
  it("gives a caller that lost the lock the winner's real error, not TIMEOUT", async () => {
    const { fetchInstancesCached } = await import('../src/cache/lock.js');
    const conn = { connectionId: 'conn-slow-fail', provider: 'aws', account: 'acct' } as const;

    const results = await Promise.allSettled([fetchInstancesCached(conn, true), fetchInstancesCached(conn, true)]);

    for (const r of results) {
      expect(r.status).toBe('rejected');
      expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'AUTH_FAILED' });
    }
  });

  it("normalizes a collector's own UNAUTHORIZED (internal secret misconfigured) to UPSTREAM_ERROR", async () => {
    const { fetchInstancesCached } = await import('../src/cache/lock.js');
    const conn = { connectionId: 'conn-unauth', provider: 'aws', account: 'acct' } as const;

    await expect(fetchInstancesCached(conn, true)).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });
});

describe('stale-while-revalidate', () => {
  const TEN_MINUTES = 10 * 60 * 1000;

  it('sends an older cached copy immediately, then the refetched data as the final frame', async () => {
    await seedCache('conn-ok', ['i-old'], TEN_MINUTES);

    const frames = connectionFrames(await getFrames(), 'conn-ok');

    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ revalidating: true, vms: [{ id: 'i-old' }] });
    expect(frames[0].vms[0].stale).toBeUndefined();
    expect(frames[1].revalidating).toBeUndefined();
    expect(frames[1]).toMatchObject({ vms: [{ id: 'i-ok' }] });
    expect(frames[1].error).toBeUndefined();
  });

  it('sends a single final frame when the cached copy is still fresh', async () => {
    const frames = connectionFrames(await getFrames(), 'conn-ok');

    expect(frames).toHaveLength(1);
    expect(frames[0].revalidating).toBeUndefined();
    expect(frames[0]).toMatchObject({ vms: [{ id: 'i-ok' }] });
  });

  it('keeps the cached copy, flagged stale with its age, when the refetch fails', async () => {
    const fetchedAt = await seedCache('conn-fail', ['i-old'], TEN_MINUTES);

    const frames = connectionFrames(await getFrames(), 'conn-fail');

    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ revalidating: true, vms: [{ id: 'i-old' }] });
    expect(frames[1].revalidating).toBeUndefined();
    expect(frames[1]).toMatchObject({
      vms: [{ id: 'i-old', stale: true, lastUpdated: new Date(fetchedAt).toISOString() }],
      error: { code: 'AUTH_FAILED' },
      fetchedAt: new Date(fetchedAt).toISOString(),
    });
  });

  it('makes a caller that lost the lock wait for the fresh data instead of returning the old copy', async () => {
    const { fetchInstancesCached } = await import('../src/cache/lock.js');
    const conn = { connectionId: 'conn-slow-ok', provider: 'aws', account: 'acct' } as const;
    const oldFetchedAt = await seedCache('conn-slow-ok', ['i-old'], TEN_MINUTES);

    const [a, b] = await Promise.all([fetchInstancesCached(conn, true), fetchInstancesCached(conn, true)]);

    for (const entry of [a, b]) {
      expect(entry.error).toBeUndefined();
      expect(entry.fetchedAt).toBeGreaterThan(oldFetchedAt);
      expect(entry.instances.map((i) => i.id)).toEqual(['i-slow']);
    }
    expect(a.fetchedAt).toBe(b.fetchedAt);
  });
});
