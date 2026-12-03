import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { env } from './env.js';
import { httpRequestDurationSeconds, httpRequestsTotal, register } from './lib/metrics.js';
import { pgErrorToHttp } from './lib/pgError.js';
import { requestIdStorage } from './lib/requestContext.js';
import { VAULT_PUBLIC_MESSAGE, VaultError } from './lib/vault.js';
import { registerInternalAuth } from './plugins/internalAuth.js';
import { registerUserRoutes } from './routes/users.js';
import { registerConnectionRoutes } from './routes/connections.js';
import { registerProviderRoutes } from './routes/providers.js';
import { registerInternalRoutes } from './routes/internal.js';
import { registerConfigRoutes } from './routes/config.js';
import { startHealthCheckScheduler } from './scheduler.js';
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

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { name: 'rbac', level: env.logLevel, redact: logRedactPaths },
    // Adopts the X-Request-Id nginx mints at the edge (see frontend/nginx.conf,
    // forwarded here via bff's clients/rbacClient.ts) as this request's own
    // id, instead of generating an unrelated one — lets one user action be
    // traced across every service's logs by one shared id.
    requestIdHeader: 'x-request-id',
  });

  app.addHook('onRequest', async (req) => {
    requestIdStorage.enterWith(req.id);
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    // A ZodError from a route's schema.parse() has no err.statusCode at
    // all, so without this check it falls into the >=500 branch below —
    // a pure client input error misreported as a server error, and one
    // that can never be told apart from a real bug in ops/monitoring.
    if (err instanceof ZodError) {
      const message = err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
      reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message } });
      return;
    }
    const pg = pgErrorToHttp(err);
    if (pg) {
      req.log.info({ err }, 'database rejected request');
      reply.status(pg.status).send({ error: { code: pg.code, message: pg.message } });
      return;
    }
    if (err instanceof VaultError) {
      req.log.error({ err }, 'vault failure');
      reply.status(err.statusCode).send({ error: { code: err.code, message: VAULT_PUBLIC_MESSAGE } });
      return;
    }
    const status = err.statusCode ?? 500;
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

  // Exempted in plugins/internalAuth.ts's PUBLIC_PATHS alongside /health so
  // Prometheus can scrape it without the internal shared secret. Never exposed
  // externally regardless — frontend/nginx.conf never proxies it, and rbac's
  // host port is cleared in docker-compose.prod.yml.
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions?.url ?? req.url;
    httpRequestsTotal.inc({ method: req.method, route, status_code: String(reply.statusCode) });
    httpRequestDurationSeconds.observe({ method: req.method, route }, reply.elapsedTime / 1000);
  });
  app.get('/metrics', { config: { rateLimit: false } }, async (_req, reply) => {
    reply.header('Content-Type', register.contentType);
    return register.metrics();
  });

  // CSP is disabled here — rbac is a pure JSON API, never the document a
  // browser renders as a page, so a CSP header on its responses is close to
  // meaningless. The real CSP that matters lives in frontend/nginx.conf.
  await app.register(helmet, { contentSecurityPolicy: false });
  // Defense-in-depth (rbac is never browser-facing — see env.ts) — no
  // trustProxy needed here, unlike bff/auth: rbac is only ever called
  // container-to-container over the internal Docker network, never through
  // Traefik/nginx, so request.ip already reflects the real calling
  // container with no forwarding header involved.
  await app.register(rateLimit, { max: env.rateLimitInternalMax, timeWindow: env.rateLimitInternalWindowMs });

  registerInternalAuth(app);
  await registerUserRoutes(app);
  await registerConnectionRoutes(app);
  await registerProviderRoutes(app);
  await registerInternalRoutes(app);
  await registerConfigRoutes(app);

  return app;
}

// Only actually binds a port (and starts the health-check scheduler) when
// this file is run directly — not when `buildApp` is imported by a test.
const isMainModule = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;
if (isMainModule) {
  const app = await buildApp();
  try {
    await app.listen({ port: env.port, host: '0.0.0.0' });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }

  // Only starts once the HTTP server is confirmed listening. PRD §6.1: automatic
  // ~6h re-validation of every stored connection — see scheduler.ts.
  startHealthCheckScheduler(app);
}
