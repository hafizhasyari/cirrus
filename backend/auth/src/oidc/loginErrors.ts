import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { AuthError, ClientAuthErrorCodes } from '@azure/msal-node';
import { env } from '../env.js';
import { redirectWithError } from './errorRedirect.js';

// Every code here is redirected to the SPA as ?authError=<code> and mapped to
// copy in frontend/src/components/LoginScreen.tsx — keep the two in sync.
// Codes name a *verified* cause; anything unrecognized lands on a generic
// code rather than a specific-but-wrong one (a past bug labeled an internal
// nonce validation failure NETWORK_ERROR, telling users to check their
// connection).

// AADSTS codes that genuinely mean "this authorization code can't be
// redeemed again" — a stale callback URL (back button, refresh, a second
// tab), fixed by simply starting over. Other invalid_grant causes (PKCE
// verifier mismatch, malformed request) are Cirrus-side and must not be
// presented as "your link expired".
const EXPIRED_CODE_AADSTS = ['AADSTS70008', 'AADSTS54005'];

function isNetworkError(err: unknown): boolean {
  return err instanceof AuthError && err.errorCode === ClientAuthErrorCodes.networkError;
}

export function classifyTokenExchangeError(err: unknown): 'NETWORK_ERROR' | 'CODE_EXPIRED' | 'TOKEN_EXCHANGE_FAILED' {
  if (isNetworkError(err)) return 'NETWORK_ERROR';
  if (err instanceof AuthError && err.errorCode === 'invalid_grant') {
    const detail = `${err.errorMessage} ${err.message}`;
    if (EXPIRED_CODE_AADSTS.some((code) => detail.includes(code))) return 'CODE_EXPIRED';
  }
  return 'TOKEN_EXCHANGE_FAILED';
}

type UpsertOutcome = 'ok' | 'NOT_INVITED' | 'RBAC_UNAVAILABLE' | 'LOGIN_FAILED';

/** Registers the login with RBAC (shared by the OIDC callback and dev-login).
 * Distinguishes "RBAC is down / overloaded — retrying later can work" from
 * "RBAC rejected the request — retrying never will", and logs the real
 * status for operators either way. */
export async function upsertOnLogin(
  req: FastifyRequest,
  body: { oid: string; tid: string; email: string; name: string },
): Promise<UpsertOutcome> {
  let res: Response;
  try {
    res = await fetch(`${env.rbacUrl}/internal/upsert-on-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-secret': env.internalSharedSecret, 'x-request-id': req.id },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    req.log.error({ err }, 'login: RBAC upsert-on-login unreachable');
    return 'RBAC_UNAVAILABLE';
  }

  if (res.status === 404) return 'NOT_INVITED';
  if (res.ok) return 'ok';

  const errorBody = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
  const upstreamCode = errorBody?.error?.code;
  if (res.status >= 500 || res.status === 429) {
    req.log.error({ status: res.status, upstreamCode }, 'login: RBAC upsert-on-login failed');
    return 'RBAC_UNAVAILABLE';
  }
  req.log.error({ status: res.status, upstreamCode }, 'login: RBAC rejected upsert-on-login');
  return 'LOGIN_FAILED';
}

/** Route-level error handler for the browser-navigated login routes
 * (/login, /callback, /dev-login): anything they throw must still land the
 * user back on the login screen with a toast, never a raw JSON error body
 * rendered as text in their tab. */
export function loginRouteErrorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply) {
  if (err.statusCode === 429) {
    req.log.warn('login: rate limited');
    return redirectWithError(reply, 'RATE_LIMITED');
  }
  if (isNetworkError(err)) {
    req.log.error({ err }, 'login: could not reach Microsoft');
    return redirectWithError(reply, 'NETWORK_ERROR');
  }
  req.log.error({ err }, 'login: unexpected failure');
  return redirectWithError(reply, 'LOGIN_FAILED');
}
