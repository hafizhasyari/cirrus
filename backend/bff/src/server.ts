import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import httpProxy from '@fastify/http-proxy';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyError } from 'fastify';
import { env } from './env.js';
import { httpRequestDurationSeconds, httpRequestsTotal, register } from './lib/metrics.js';
import { requestIdStorage } from './lib/requestContext.js';
import { UPSTREAM_PUBLIC_MESSAGES, UpstreamError } from './lib/upstreamError.js';
import { registerCsrfProtection } from './plugins/csrf.js';
import { registerSessionMiddleware } from './plugins/session.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerConfigRoutes } from './routes/config.js';
import { registerConnectionRoutes } from './routes/connections.js';
import { registerGcpRoutes } from './routes/gcp.js';
import { registerProviderRoutes } from './routes/providers.js';
import { registerUserRoutes } from './routes/users.js';
import { registerVmRoutes } from './routes/vms.js';
import { version } from './version.js';

// Precautionary — Fastify's default request/response serializer never
// includes headers/cookies/bodies, so nothing today actually logs these
// paths. This just keeps a future debug log (e.g. someone adding
// req.headers to a log call) from leaking a session cookie/token by default.
const logRedactPaths = [
  'req.headers.cookie',
  'req.headers.authorization',
  'req.headers["x-internal-secret"]',
  'res.headers["set-cookie"]',
  'token',
  'accessToken',
  'sessionJwt',
  'secret',
  'password',
];

const app = Fastify({
  logger: { name: 'bff', level: env.logLevel, redact: logRedactPaths },
  trustProxy: true,
  // Adopts the X-Request-Id nginx mints at the edge (see frontend/nginx.conf)
  // as this request's own id, instead of generating an unrelated one — lets
  // one user action be traced across every service's logs by one shared id.
  requestIdHeader: 'x-request-id',
});

// Echoed back on every response so the frontend can show it as an error's
// "Ref" — a user's screenshot then maps straight to this request's log lines.
app.addHook('onRequest', async (req, reply) => {
  requestIdStorage.enterWith(req.id);
  reply.header('x-request-id', req.id);
});

app.setErrorHandler((err: FastifyError, req, reply) => {
  const status = err.statusCode ?? 500;

  // /auth/login, /auth/callback, /auth/dev-login are top-level browser
  // navigations proxied to auth — if auth itself is down (reply-from's
  // 502/503/504), land the user back on the login screen with a toast
  // rather than raw JSON rendered as text in their tab.
  if (status >= 500 && req.method === 'GET' && req.url.startsWith('/auth/') && req.url !== '/auth/me') {
    req.log.error({ err }, 'auth service unavailable for a login navigation');
    reply.redirect(`/?authError=SERVICE_UNAVAILABLE&ref=${encodeURIComponent(req.id.slice(0, 8))}`);
    return;
  }

  if (err instanceof UpstreamError) {
    req.log.error({ err }, 'upstream service failure');
    reply.status(err.statusCode).send({ error: { code: err.code, message: UPSTREAM_PUBLIC_MESSAGES[err.code] } });
    return;
  }
  if (status === 502 || status === 503 || status === 504) {
    // e.g. @fastify/reply-from failing to reach auth on a proxied route.
    req.log.error({ err }, 'upstream service failure');
    const code = status === 504 ? 'UPSTREAM_TIMEOUT' : status === 503 ? 'SERVICE_UNAVAILABLE' : 'UPSTREAM_ERROR';
    reply.status(status).send({ error: { code, message: UPSTREAM_PUBLIC_MESSAGES[code] } });
    return;
  }
  if (status >= 500) {
    req.log.error({ err }, 'unhandled request error');
    reply.status(status).send({ error: { code: 'INTERNAL_ERROR', message: 'Internal Server Error' } });
    return;
  }
  if (status === 429) {
    reply.status(429).send({ error: { code: 'RATE_LIMITED', message: 'Too many requests. Wait a moment and try again.' } });
    return;
  }
  // Fastify's own FST_ERR_* (malformed JSON, bad content-type, ...) carry
  // framework-internal wording; keep the status, not the text.
  if (!err.code || err.code.startsWith('FST_')) {
    req.log.info({ err }, 'rejected malformed request');
    reply.status(status).send({ error: { code: 'BAD_REQUEST', message: 'The request was invalid.' } });
    return;
  }
  reply.status(status).send({ error: { code: err.code, message: err.message } });
});

app.setNotFoundHandler((_req, reply) => {
  reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Not found.' } });
});

app.get('/health', { config: { rateLimit: false } }, async () => ({ status: 'ok', version }));

// Never exposed externally — frontend/nginx.conf only proxies /api/,
// /api/vms, /auth/, and /, never /metrics, and bff's host port is cleared
// entirely in docker-compose.prod.yml. Safe to leave unauthenticated the
// same way /health already is.
app.addHook('onResponse', async (req, reply) => {
  const route = req.routeOptions?.url ?? req.url;
  httpRequestsTotal.inc({ method: req.method, route, status_code: String(reply.statusCode) });
  httpRequestDurationSeconds.observe({ method: req.method, route }, reply.elapsedTime / 1000);
});
app.get('/metrics', { config: { rateLimit: false } }, async (_req, reply) => {
  reply.header('Content-Type', register.contentType);
  return register.metrics();
});

await app.register(cors, { origin: env.corsOrigin, credentials: true });
// CSP is disabled here — bff is a pure JSON/proxy API, never the document a
// browser renders as a page, so a CSP header on its responses is close to
// meaningless. The real CSP that matters lives in frontend/nginx.conf.
await app.register(helmet, { contentSecurityPolicy: false });
await app.register(rateLimit, { max: env.rateLimitApiMax, timeWindow: env.rateLimitApiWindowMs });
await app.register(cookie);

// Proxy the OIDC dance straight through to the Auth Service so it can set/read
// its own cookies on the browser-visible response. /auth/me is handled locally
// below (a static route always wins over these proxied paths in Fastify's router).
await app.register(httpProxy, { upstream: env.authUrl, prefix: '/auth/login', rewritePrefix: '/login' });
await app.register(httpProxy, { upstream: env.authUrl, prefix: '/auth/callback', rewritePrefix: '/callback' });
await app.register(httpProxy, {
  upstream: env.authUrl,
  prefix: '/auth/logout',
  rewritePrefix: '/logout',
  httpMethods: ['POST'],
});
// TEMPORARY: proxies the dev-login bypass too — harmless to register
// unconditionally here since the Auth Service 404s unless it has
// DEV_LOGIN_ENABLED=true itself; the "off by default" guarantee lives there.
await app.register(httpProxy, { upstream: env.authUrl, prefix: '/auth/dev-login', rewritePrefix: '/dev-login' });

registerSessionMiddleware(app);
registerCsrfProtection(app);

await registerAuthRoutes(app);
await registerVmRoutes(app);
await registerConnectionRoutes(app);
await registerUserRoutes(app);
await registerProviderRoutes(app);
await registerGcpRoutes(app);
await registerConfigRoutes(app);

app.listen({ port: env.port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
