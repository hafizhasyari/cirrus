import type { FastifyInstance } from 'fastify';
import { AuthError, ClientAuthErrorCodes, InteractionRequiredAuthError } from '@azure/msal-node';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/oidc/msalClient.js', () => ({
  msalClient: {
    acquireTokenByCode: vi.fn(),
    getAuthCodeUrl: vi.fn(async () => 'https://login.microsoftonline.com/fake-authorize-url'),
  },
  cryptoProvider: {
    generatePkceCodes: vi.fn(async () => ({ verifier: 'fake-verifier', challenge: 'fake-challenge' })),
    createNewGuid: vi.fn(() => 'fake-state-nonce'),
  },
  SCOPES: ['openid', 'profile'],
}));

const { msalClient } = await import('../src/oidc/msalClient.js');
const { buildApp } = await import('../src/server.js');

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  vi.mocked(msalClient.acquireTokenByCode).mockReset();
  vi.stubGlobal('fetch', vi.fn());
});

/** Asserts a redirect back to the SPA carrying `authError=<code>` plus the
 * `ref` (request-id prefix) the login toast shows to the user. */
function expectAuthErrorRedirect(location: string | undefined, code: string, requestId: string) {
  const url = new URL(location ?? '');
  expect(`${url.origin}${url.pathname}`).toBe('http://localhost:5173/');
  expect(url.searchParams.get('authError')).toBe(code);
  expect(url.searchParams.get('ref')).toBe(requestId.slice(0, 8));
}

/** Drives a real /login request to get a validly-signed `auth_flow` cookie —
 * simpler and more realistic than hand-rolling fastify-cookie's signing. */
async function getFlowCookie(): Promise<string> {
  const res = await app.inject({ method: 'GET', url: '/login' });
  const flowCookie = res.cookies.find((c) => c.name === 'auth_flow');
  if (!flowCookie) throw new Error('expected /login to set an auth_flow cookie');
  return flowCookie.value;
}

describe('GET /callback', () => {
  it('exchanges the code, upserts via RBAC, and redirects with a session cookie on success', async () => {
    const flowCookie = await getFlowCookie();
    vi.mocked(msalClient.acquireTokenByCode).mockResolvedValue({
      idTokenClaims: { oid: 'user-oid-1', tid: 'tenant-1', name: 'Test User', preferred_username: 'test@example.com' },
      // biome-ignore lint: minimal fake token response, only idTokenClaims is read
    } as never);
    vi.mocked(fetch).mockResolvedValue(new Response('{}', { status: 200 }));

    const res = await app.inject({
      method: 'GET',
      url: '/callback?code=fake-code&state=fake-state-nonce',
      cookies: { auth_flow: flowCookie },
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('http://localhost:5173/');
    expect(res.cookies.some((c) => c.name === 'cirrus_session')).toBe(true);
    // msal-node >=7.1 rejects the ID token (nonceMismatch) if the nonce sent
    // in /login's auth URL isn't passed back to acquireTokenByCode.
    expect(msalClient.acquireTokenByCode).toHaveBeenCalledWith(
      expect.objectContaining({ nonce: 'fake-state-nonce', codeVerifier: 'fake-verifier' }),
    );
    expect(fetch).toHaveBeenCalledWith(
      'http://rbac.test.invalid/internal/upsert-on-login',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('redirects with authError=INVALID_FLOW when there is no auth_flow cookie', async () => {
    const requestId = '0123456789abcdef0123456789abcdef';
    const res = await app.inject({
      method: 'GET',
      url: '/callback?code=fake-code&state=fake-state-nonce',
      headers: { 'x-request-id': requestId },
    });

    expect(res.statusCode).toBe(302);
    expectAuthErrorRedirect(res.headers.location, 'INVALID_FLOW', requestId);
    expect(res.headers['x-request-id']).toBe(requestId);
  });

  it('redirects with authError=NOT_INVITED when RBAC reports the user was never invited', async () => {
    const flowCookie = await getFlowCookie();
    vi.mocked(msalClient.acquireTokenByCode).mockResolvedValue({
      idTokenClaims: { oid: 'user-oid-2', tid: 'tenant-1', name: 'Uninvited User', preferred_username: 'uninvited@example.com' },
    } as never);
    vi.mocked(fetch).mockResolvedValue(new Response('{}', { status: 404 }));

    const requestId = 'fedcba9876543210fedcba9876543210';
    const res = await app.inject({
      method: 'GET',
      url: '/callback?code=fake-code&state=fake-state-nonce',
      cookies: { auth_flow: flowCookie },
      headers: { 'x-request-id': requestId },
    });

    expect(res.statusCode).toBe(302);
    expectAuthErrorRedirect(res.headers.location, 'NOT_INVITED', requestId);
  });
});

describe('GET /callback error classification', () => {
  async function callbackWith(flowCookie: string) {
    return app.inject({
      method: 'GET',
      url: '/callback?code=fake-code&state=fake-state-nonce',
      cookies: { auth_flow: flowCookie },
    });
  }

  function authErrorOf(location: string | undefined): string | null {
    return new URL(location ?? '').searchParams.get('authError');
  }

  it('reports NETWORK_ERROR only for a genuine msal network failure', async () => {
    const flowCookie = await getFlowCookie();
    vi.mocked(msalClient.acquireTokenByCode).mockRejectedValue(new AuthError(ClientAuthErrorCodes.networkError));

    const res = await callbackWith(flowCookie);

    expect(authErrorOf(res.headers.location)).toBe('NETWORK_ERROR');
  });

  it('reports CODE_EXPIRED when Microsoft says the code expired or was already redeemed', async () => {
    const flowCookie = await getFlowCookie();
    vi.mocked(msalClient.acquireTokenByCode).mockRejectedValue(
      new InteractionRequiredAuthError('invalid_grant', 'corr-id', 'AADSTS70008: The provided authorization code has expired.', 'bad_token'),
    );

    const res = await callbackWith(flowCookie);

    expect(authErrorOf(res.headers.location)).toBe('CODE_EXPIRED');
  });

  it('reports TOKEN_EXCHANGE_FAILED for other invalid_grant causes and internal validation errors', async () => {
    const flowCookie = await getFlowCookie();
    vi.mocked(msalClient.acquireTokenByCode).mockRejectedValue(
      new InteractionRequiredAuthError('invalid_grant', 'corr-id', 'AADSTS501481: The Code_Verifier does not match.', ''),
    );
    expect(authErrorOf((await callbackWith(flowCookie)).headers.location)).toBe('TOKEN_EXCHANGE_FAILED');

    // The msal-node 7.1 nonce regression — previously mislabeled NETWORK_ERROR.
    const flowCookie2 = await getFlowCookie();
    vi.mocked(msalClient.acquireTokenByCode).mockRejectedValue(new AuthError(ClientAuthErrorCodes.nonceMismatch));
    expect(authErrorOf((await callbackWith(flowCookie2)).headers.location)).toBe('TOKEN_EXCHANGE_FAILED');
  });

  it('distinguishes RBAC being unreachable/overloaded from RBAC rejecting the login', async () => {
    const claims = { idTokenClaims: { oid: 'oid', tid: 'tid', name: 'N', preferred_username: 'n@example.com' } } as never;

    vi.mocked(msalClient.acquireTokenByCode).mockResolvedValue(claims);
    vi.mocked(fetch).mockRejectedValue(new TypeError('fetch failed'));
    expect(authErrorOf((await callbackWith(await getFlowCookie())).headers.location)).toBe('RBAC_UNAVAILABLE');

    vi.mocked(fetch).mockResolvedValue(new Response('{}', { status: 503 }));
    expect(authErrorOf((await callbackWith(await getFlowCookie())).headers.location)).toBe('RBAC_UNAVAILABLE');

    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ error: { code: 'VALIDATION_ERROR' } }), { status: 400 }));
    expect(authErrorOf((await callbackWith(await getFlowCookie())).headers.location)).toBe('LOGIN_FAILED');
  });

  it('separates access_denied from other OAuth errors returned by Microsoft', async () => {
    const denied = await app.inject({ method: 'GET', url: '/callback?error=access_denied&error_description=AADSTS65004' });
    expect(authErrorOf(denied.headers.location)).toBe('OAUTH_ACCESS_DENIED');

    const other = await app.inject({ method: 'GET', url: '/callback?error=server_error' });
    expect(authErrorOf(other.headers.location)).toBe('OAUTH_ERROR');
  });
});

describe('GET /login', () => {
  it('redirects with a toast code instead of rendering raw JSON when building the auth URL throws', async () => {
    vi.mocked(msalClient.getAuthCodeUrl).mockRejectedValueOnce(new Error('authority discovery failed'));

    const res = await app.inject({ method: 'GET', url: '/login' });

    expect(res.statusCode).toBe(302);
    expect(new URL(res.headers.location ?? '').searchParams.get('authError')).toBe('LOGIN_FAILED');
  });
});
