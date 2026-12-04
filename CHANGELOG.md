# Changelog

All notable changes to Cirrus are documented here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.0.0/); versioning follows
the lockstep scheme described in `CLAUDE.md`'s "Versioning" section.

## [1.3.0] - 2026-12-04

### Upgrade notes
- Drop-in upgrade from 1.2.0: no database or volume migration. Pull the
  new images and restart; existing cached inventory in Redis stays usable.

### Changed
- Inventory now renders instantly on every visit within 24 hours of the
  last fetch: a connection's cached VMs are shown right away and refreshed
  live in the same load, rows updating in place as each provider answers
  ("Refreshing X/Y connections…" stays up until then). Previously any visit
  more than 3 minutes after the last fetch waited on every provider again.
  Cached inventory is now kept for 24 hours instead of 15 minutes.
- The "Stale" badge's tooltip now says how old the data shown is.
- Two people loading or refreshing at the same moment now both get the
  refetched data; the second one used to silently keep the older copy.
- Dependency updates: the AWS SDK for Go (AWS collector), `jose` and
  `oxlint`.

### Fixed
- Clicking Refresh several times in quick succession no longer starts
  parallel refreshes, which made the progress counter overshoot (e.g.
  "16/12").
- A dismissed outage banner no longer reappears on every inventory update;
  it only comes back when the set of failing connections changes.
- Retrying a failed Connections or Users load no longer flashes the empty
  state before the data or the error shows up.

## [1.2.0] - 2026-12-03

### Upgrade notes
- **This release is not a drop-in upgrade: PostgreSQL moves from 17 to
  18 and needs a one-time data migration.** `docker-compose.yml` now points
  Postgres at a new, empty volume (`pgdata18`); starting 1.2.0 without
  migrating first brings up an empty database. Follow the dump/restore
  procedure in `CLAUDE.md` ("Postgres major upgrades") before starting the
  rest of the stack. The old 17 volume (`pgdata`) is left untouched as the
  rollback path.

### Changed
- Runtime upgrades: Node.js 24 → 26 (current LTS) for all Node services
  and the frontend build, Go 1.26 → 1.27 for the collectors, and
  PostgreSQL 17 → 18.
- Dependency updates across the Go collectors (AWS, Google Cloud, Oracle,
  Alibaba SDKs and more) and the npm workspaces (Fastify plugins, React,
  TanStack Router, `jose`, `pg`, and more).
- Dependabot no longer proposes major-version jumps for Node.js or for the
  data-bearing images (PostgreSQL, Redis, Vault); those are upgraded by
  hand with a migration plan.

### Fixed
- Signing out took two clicks — the first one left an empty Inventory page
  showing "Unknown user". An expired session had the same problem.
- Alibaba Cloud: a temporary network problem reaching one region no longer
  hides the whole connection's inventory; that region is skipped and the
  rest still load.
- AWS: Lightsail is no longer queried in opt-in regions the account hasn't
  enabled, which filled the logs with errors on every refresh.
- Fixed the CI vulnerability scan (`govulncheck`), which crashed on Go
  1.27.

## [1.1.0] - 2026-12-03

### Security
- Patched every known vulnerability in code that ships to production,
  found by a full dependency audit (npm, Go modules, container images):
  `@azure/msal-node` 5 → 7 (auth-code-flow parameter disclosure), plus
  `undici`, `ws`, `zod`, `fastify`, `fast-uri`, `ip-address`, `seroval`,
  `vite`, and Go `x/net`/`x/crypto`/`x/text`/`grpc`/`otel`.
- Upgraded HashiCorp Vault 2.0.4 → 2.2.2 (the 2.0 line no longer receives
  security patches) and Prometheus v3.7.3 → v3.16.0.
- CI now fails on high-severity advisories in production dependencies
  (`npm audit`) and on reachable Go vulnerabilities (`govulncheck`), and
  Dependabot proposes weekly dependency updates.

### Added
- Search the inventory by private or public IP address, and copy any IP
  with one click from the table or the VM detail drawer.
- Error messages for unexpected failures now include a short **Ref** code
  that support can match to the exact server log entry.
- Connections whose credentials are valid but missing a permission (IAM
  policy, OCI policy, disabled API) are now reported separately from
  rejected credentials, so Admins know whether to fix the key or the policy.
- One Telegram summary per scheduled health check listing connections that
  couldn't be checked because of an infrastructure problem.

### Fixed
- Signing in with Microsoft failed after the msal-node upgrade (the ID
  token's nonce wasn't passed back for validation); it also wrongly showed
  "Could not reach Microsoft".
- Sign-in errors now state their real cause (expired sign-in link, Cirrus
  unavailable, access denied, too many attempts, …) and never show raw JSON
  in the browser.
- A backend outage no longer looks like every user being logged out, and a
  failed inventory refresh no longer reports "Inventory refreshed" with an
  empty table.
- A collector outage or provider timeout no longer marks connections as
  broken (which also hid their VMs); only rejected credentials or missing
  permissions change a connection's status. Testing unsaved values in the
  edit drawer no longer changes the saved connection's status either.
- AWS: a region blocked by an organization policy no longer fails the whole
  inventory. OCI: a compartment-scoped policy no longer hides every VM, and
  a fully failed fetch is reported instead of showing an empty inventory.
  GCP: Test Connection no longer passes when the service account can't list
  instances, and edited connection settings take effect immediately.
- Several failure toasts appeared green (styled as success); they are now
  red. An expired session now returns you to the login screen.
- After a failed first inventory load, Retry works again.
- The inventory table now shows every matching VM instead of stopping at
  the first 100.
- Duplicate emails, deleted records, and credential-store outages return
  clear errors instead of a generic server error.

### Changed
- Scheduled connection health checks now run at fixed local times (e.g.
  00:00/06:00/12:00/18:00 WIB for the 6-hour default) instead of drifting
  with container restart time.

## [1.0.4] - 2026-09-21

### Security
- Provider Collectors (all 5) now require the shared internal secret on
  every request. Previously, any caller reachable on the internal Docker
  network could fetch a connection's full VM inventory with no credentials
  at all, bypassing the BFF's session check and RBAC's per-user connection
  scoping entirely — found via a full internal penetration test of this
  deployment.
- RBAC's internal connection-config endpoint (the one that returns a
  connection's Vault-backed secret to its collector) now also verifies the
  calling collector's own identity, not just the shared secret — a
  compromised collector can no longer read another provider's credentials
  through it.
- Added a double-submit CSRF cookie on top of the existing SameSite cookie
  + CORS origin allowlist.
- Added rate limiting to RBAC, the Aggregator, and all 5 Go collectors —
  previously only the BFF and Auth Service had any.

### Fixed
- RBAC and the Auth Service now return a proper `400` with a clear
  per-field message for invalid input, instead of a generic `500`.

### Changed
- Pinned the frontend's `phantom-ui` dependency to an exact version and
  patched an unrelated `nanoid` advisory.

## [1.0.3] - 2026-09-01

### Added
- `aggregator` load-test tool (`npm run loadtest -w aggregator`) validating
  PRD §9's performance targets against a synthetic 500-VM/5-provider fleet
  using disposable testcontainers + fake collectors — no live stack needed.
- Pre-commit hook (husky + lint-staged) running oxlint and a typecheck
  against staged frontend files before every commit.

### Fixed
- VM Detail drawer's id (e.g. a long OCI OCID) no longer gets clipped —
  it now wraps across multiple lines like the Inventory table already does.

## [1.0.2] - 2026-08-22

### Fixed
- Inventory's refresh progress indicator ("Refreshing X/Y connections…") now
  counts only the connections a Viewer is actually assigned to, instead of
  every connection in the system.
- Inventory's "Providers connected" stat card now reflects a Viewer's own
  assigned connections instead of always showing 0.
- A Viewer no longer sees outage banners (e.g. "X not responding") for cloud
  providers they have no connection to.

## [1.0.1] - 2026-08-21

### Added
- GitHub Actions workflow (`publish-images.yml`) that builds and publishes
  all 10 first-party service images to GHCR on a `vX.Y.Z` tag push or
  manual dispatch.

### Changed
- Traefik's routing hostname and the Let's Encrypt wildcard cert domain are
  now driven by env vars (`TRAEFIK_HOSTNAME`/`TRAEFIK_CERT_DOMAIN`) instead
  of a hardcoded real domain.
- Resend's sender-email fallback is now a generic example address instead
  of a hardcoded real one.

### Security
- Redacted sensitive detail ahead of making the repository public: a real
  production IP address, a literal exploit-shaped dev-login URL example,
  and the maintainer's personal email.
- Republished the 1.0.0 service images — two of the redacted strings
  (Resend/seed-admin defaults, an invite-email placeholder) had already
  been baked into their compiled output.

## [1.0.0] - 2026-08-20

Initial release — the full MVP per `PRD.md`.

### Added
- Core microservices architecture on Docker Compose: API Gateway/BFF, Auth
  Service, RBAC Service, Inventory Aggregator, and 5 independent Go
  Provider Collectors, backed by PostgreSQL, Redis, and HashiCorp Vault
  (KV v2, production mode).
- Real Microsoft Entra ID OIDC login (single-tenant), with Admin/Viewer
  RBAC and per-Viewer assignment of specific cloud connections.
- Real provider integrations for all 5 clouds: AWS (EC2 + Lightsail), GCP
  (Compute Engine via Workload Identity Federation), Alibaba Cloud (ECS),
  OCI (Core Compute with multi-region/multi-compartment auto-discovery),
  and Biznet Gio Cloud (NEO Lite/NEO Lite Pro).
- React + TypeScript + Vite frontend with real URL routing, streaming
  (NDJSON) Inventory load/refresh, account/region/provider filters, column
  sorting, a responsive layout, and light/dark theme.
- Manual ("Test Connection") and scheduled (every 6h) connection
  health-checks, per-provider setup guides, Resend-based user-invite
  emails, and admin safeguards against self-removal or removing/demoting
  the last remaining admin.
- Production hardening: CORS policy, rate limiting, security headers
  (helmet + nginx CSP), log redaction, cross-service request tracing,
  per-service resource limits, log rotation, Postgres/Vault backup jobs,
  Prometheus metrics, and Telegram outage alerting.
- Lockstep semantic versioning across all 10 first-party services.
