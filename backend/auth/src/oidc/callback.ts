import type { FastifyInstance } from 'fastify';
import { AuthError, ClientAuthErrorCodes, type AuthorizationCodeRequest } from '@azure/msal-node';
import { env } from '../env.js';
import { signSession } from '../jwt.js';
import { clearSessionCookies, setSessionCookies } from '../lib/sessionCookies.js';
import { cryptoProvider, msalClient, SCOPES } from './msalClient.js';
import { redirectWithError } from './errorRedirect.js';
import { classifyTokenExchangeError, loginRouteErrorHandler, upsertOnLogin } from './loginErrors.js';

interface FlowState {
  verifier: string;
  state: string;
  nonce: string;
}

// A blip on the outbound call to Microsoft's token endpoint (seen in
// production as AuthError errorCode "network_error") is transient, not a
// rejection of the code/verifier — worth one retry before giving up.
async function acquireTokenWithRetry(params: AuthorizationCodeRequest, attempts = 2) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await msalClient.acquireTokenByCode(params);
    } catch (err) {
      const isNetworkError = err instanceof AuthError && err.errorCode === ClientAuthErrorCodes.networkError;
      if (!isNetworkError || attempt === attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error('unreachable');
}

export async function registerOidcRoutes(app: FastifyInstance) {
  const loginRateLimit = { config: { rateLimit: { max: env.rateLimitLoginMax, timeWindow: env.rateLimitLoginWindowMs } } };

  // getAuthCodeUrl does authority discovery over the network, so this can
  // throw — loginRouteErrorHandler turns that into a toast, not raw JSON.
  app.get('/login', { ...loginRateLimit, errorHandler: loginRouteErrorHandler }, async (req, reply) => {
    const { verifier, challenge } = await cryptoProvider.generatePkceCodes();
    const state = cryptoProvider.createNewGuid();
    const nonce = cryptoProvider.createNewGuid();

    const flow: FlowState = { verifier, state, nonce };
    reply.setCookie('auth_flow', JSON.stringify(flow), {
      httpOnly: true,
      secure: env.cookieSecure,
      sameSite: 'lax',
      path: '/',
      signed: true,
      maxAge: 600,
    });

    const authUrl = await msalClient.getAuthCodeUrl({
      scopes: SCOPES,
      redirectUri: env.redirectUri,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      state,
      nonce,
    });

    reply.redirect(authUrl);
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string; error_description?: string } }>(
    '/callback',
    { errorHandler: loginRouteErrorHandler },
    async (req, reply) => {
      const { code, state, error, error_description } = req.query;

      if (error) {
        reply.clearCookie('auth_flow', { path: '/' });
        // Microsoft's own error_description (AADSTS code + reason) is the
        // only record of *why* — e.g. "user cancelled" vs "user not
        // assigned to this app" — so it belongs in the log, not the URL.
        req.log.warn({ oauthError: error, oauthErrorDescription: error_description }, 'login: Microsoft returned an error');
        return redirectWithError(reply, error === 'access_denied' ? 'OAUTH_ACCESS_DENIED' : 'OAUTH_ERROR');
      }

      const rawFlowCookie = req.cookies.auth_flow;
      const unsigned = rawFlowCookie ? req.unsignCookie(rawFlowCookie) : null;
      let flow: FlowState | null = null;
      if (rawFlowCookie && unsigned?.valid && unsigned.value) {
        try {
          flow = JSON.parse(unsigned.value) as FlowState;
        } catch {
          // Validly signed but unparseable — treated the same as missing.
        }
      }
      if (!flow) {
        req.log.info({ hasCookie: Boolean(rawFlowCookie) }, 'login: missing or invalid auth_flow cookie');
        return redirectWithError(reply, 'INVALID_FLOW');
      }

      if (!code || state !== flow.state) {
        reply.clearCookie('auth_flow', { path: '/' });
        req.log.warn({ hasCode: Boolean(code) }, 'login: state mismatch');
        return redirectWithError(reply, 'STATE_MISMATCH');
      }

      // Deliberately NOT clearing auth_flow yet: if the exchange below fails
      // on a transient network error, the cookie (still within its 10-minute
      // maxAge) needs to survive so a hard-refresh of this same callback URL
      // can genuinely retry rather than dying on a missing-cookie check.
      // nonce must be passed back here: since msal-node 7.1 the ID token's
      // nonce claim is validated strictly, and a nonce sent in /login's
      // auth URL with none supplied here is rejected as nonceMismatch.
      let tokenResponse;
      try {
        tokenResponse = await acquireTokenWithRetry({
          code,
          scopes: SCOPES,
          redirectUri: env.redirectUri,
          codeVerifier: flow.verifier,
          nonce: flow.nonce,
        });
      } catch (err) {
        const outcome = classifyTokenExchangeError(err);
        const { errorCode, subError } = err as { errorCode?: string; subError?: string };
        req.log.error({ err, errorCode, subError, outcome }, 'token exchange with Microsoft failed');
        return redirectWithError(reply, outcome);
      }

      // The code is spent now regardless of what happens next — the flow's
      // job is done, so it's safe (and correct) to clear it from here on.
      reply.clearCookie('auth_flow', { path: '/' });

      const claims = (tokenResponse.idTokenClaims ?? {}) as Record<string, unknown>;
      const oid = claims.oid as string | undefined;
      const tid = claims.tid as string | undefined;
      const name = (claims.name as string | undefined) ?? '';
      const preferredUsername = (claims.preferred_username as string | undefined) ?? '';

      if (!oid || !tid) {
        req.log.error({ hasOid: Boolean(oid), hasTid: Boolean(tid) }, 'login: ID token missing oid/tid claims');
        return redirectWithError(reply, 'MISSING_CLAIMS');
      }

      const outcome = await upsertOnLogin(req, { oid, tid, email: preferredUsername, name });
      if (outcome !== 'ok') return redirectWithError(reply, outcome);

      const sessionJwt = await signSession({ oid, tid, name, preferredUsername });

      setSessionCookies(reply, sessionJwt);

      reply.redirect(env.postLoginRedirect);
    },
  );

  app.post('/logout', async (req, reply) => {
    clearSessionCookies(reply);
    return { ok: true };
  });
}
