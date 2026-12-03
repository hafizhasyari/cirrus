import type { FastifyRequest } from 'fastify';
import { errors } from 'jose';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UpstreamError } from '../src/lib/upstreamError.js';

vi.mock('jose', async (importOriginal) => {
  const actual = await importOriginal<typeof import('jose')>();
  return { ...actual, jwtVerify: vi.fn(), createRemoteJWKSet: vi.fn(() => ({})) };
});
vi.mock('../src/clients/rbacClient.js', () => ({ whoami: vi.fn() }));

const { jwtVerify } = await import('jose');
const { whoami } = await import('../src/clients/rbacClient.js');
const { resolveSession } = await import('../src/plugins/session.js');

function fakeReq(cookie?: string): FastifyRequest {
  return { cookies: cookie ? { cirrus_session: cookie } : {}, log: { error: vi.fn() } } as unknown as FastifyRequest;
}

const user = { id: 'u1', name: 'U', email: 'u@example.com', role: 'viewer', connectionIds: [] };

beforeEach(() => {
  vi.mocked(jwtVerify).mockReset();
  vi.mocked(whoami).mockReset();
});

describe('resolveSession', () => {
  it('treats a missing cookie as anonymous', async () => {
    expect(await resolveSession(fakeReq())).toEqual({ user: null });
  });

  it('treats an expired or forged token as anonymous, not as an outage', async () => {
    vi.mocked(jwtVerify).mockRejectedValue(new errors.JWTExpired('expired', {}));
    expect(await resolveSession(fakeReq('tok'))).toEqual({ user: null });

    vi.mocked(jwtVerify).mockRejectedValue(new errors.JWSSignatureVerificationFailed());
    expect(await resolveSession(fakeReq('tok'))).toEqual({ user: null });
  });

  it('reports the session as unavailable when auth JWKS cannot be fetched', async () => {
    vi.mocked(jwtVerify).mockRejectedValue(new errors.JWKSTimeout());
    const req = fakeReq('tok');
    expect(await resolveSession(req)).toEqual({ unavailable: true });
    expect(req.log.error).toHaveBeenCalled();
  });

  it('reports the session as unavailable when rbac whoami fails, instead of logging the user out', async () => {
    vi.mocked(jwtVerify).mockResolvedValue({ payload: { oid: 'o', tid: 't' } } as never);
    vi.mocked(whoami).mockRejectedValue(new UpstreamError('UPSTREAM_ERROR', 'rbac whoami responded 429'));
    const req = fakeReq('tok');
    expect(await resolveSession(req)).toEqual({ unavailable: true });
    expect(req.log.error).toHaveBeenCalled();
  });

  it('returns the rbac user for a valid session', async () => {
    vi.mocked(jwtVerify).mockResolvedValue({ payload: { oid: 'o', tid: 't' } } as never);
    vi.mocked(whoami).mockResolvedValue(user as never);
    expect(await resolveSession(fakeReq('tok'))).toEqual({ user });
  });
});
