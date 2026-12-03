import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthenticatedUser, SessionClaims } from '@cirrus/shared-types';
import { env } from '../env.js';
import { whoami } from '../clients/rbacClient.js';

const jwks = createRemoteJWKSet(new URL('/.well-known/jwks.json', env.authUrl));

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthenticatedUser;
    /** Set when the session cookie couldn't be checked at all (auth's JWKS
     * or rbac's whoami unreachable/failing) — distinct from "no valid
     * session". requireAuth answers 503 instead of 401 so an outage doesn't
     * masquerade as every user being logged out. */
    sessionUnavailable?: boolean;
  }
}

// jose error codes that mean the token itself is bad (expired, forged,
// wrong audience, signed by a rotated-out key) — the visitor is simply not
// logged in. Every other failure (JWKS timeout, JWKS non-200, a network
// error, rbac whoami failing) is infrastructure trouble, not the user's.
const INVALID_TOKEN_CODES = new Set([
  'ERR_JWT_EXPIRED',
  'ERR_JWT_INVALID',
  'ERR_JWT_CLAIM_VALIDATION_FAILED',
  'ERR_JWS_INVALID',
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
  'ERR_JWKS_NO_MATCHING_KEY',
  'ERR_JWKS_MULTIPLE_MATCHING_KEYS',
  'ERR_JOSE_ALG_NOT_ALLOWED',
  'ERR_JOSE_NOT_SUPPORTED',
]);

type SessionResult = { user: AuthenticatedUser | null } | { unavailable: true };

export async function resolveSession(req: FastifyRequest): Promise<SessionResult> {
  const token = req.cookies[env.cookieName];
  if (!token) return { user: null };

  let claims: SessionClaims;
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer: env.jwtIssuer, audience: env.jwtAudience });
    claims = payload as unknown as SessionClaims;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code && INVALID_TOKEN_CODES.has(code)) return { user: null };
    req.log.error({ err }, 'session: could not verify session token (auth JWKS unavailable?)');
    return { unavailable: true };
  }

  try {
    return { user: await whoami(claims.oid, claims.tid) };
  } catch (err) {
    req.log.error({ err }, 'session: rbac whoami failed');
    return { unavailable: true };
  }
}

export function registerSessionMiddleware(app: FastifyInstance) {
  app.addHook('onRequest', async (req) => {
    const result = await resolveSession(req);
    if ('unavailable' in result) {
      req.sessionUnavailable = true;
      return;
    }
    req.user = result.user ?? undefined;
  });
}
