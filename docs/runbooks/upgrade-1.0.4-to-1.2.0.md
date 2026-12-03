# Runbook: upgrade production from 1.0.4 to 1.2.0

For production deployments that pull the published images from GHCR
(`ghcr.io/hafizhasyari/cirrus/<service>:<version>`) with their own compose
file. It upgrades straight from **1.0.4** to **1.2.0**, covering everything
in between (see `CHANGELOG.md`, sections 1.1.0 and 1.2.0).

**Plan a maintenance window of 15–30 minutes.** The app is down from step 5
until step 10.

## Why this upgrade needs care

| Change | Risk | Handled in |
|---|---|---|
| **PostgreSQL 17 → 18** | Data directories aren't compatible across major versions, and the 18 image stores data at a new path. Just changing the tag starts Postgres with an **empty** database. | Steps 6, 7, 9 (dump, then restore into a new volume) |
| **Vault 2.0.4 → 2.2.2** | Vault doesn't support downgrades. Once 2.2.2 has opened the data, the only way back is restoring a backup. | Steps 6 and 8, plus "Rollback" |
| **msal-node 5 → 7** (Microsoft login) | Login was broken by this upgrade until the nonce fix included in 1.2.0. | Step 12 (real login test) |
| Node 24 → 26, Go 1.26 → 1.27, Prometheus 3.7 → 3.16 | Low: baked into the images, already verified on the dev server. | — |

The bind-mounted config files (`vault/`, `backup/`, `prometheus/`) are
**unchanged** between 1.0.4 and 1.2.0. The only new environment variable,
`HEALTH_CHECK_TZ`, is optional and defaults to `Asia/Jakarta`.

## What has and hasn't been rehearsed

- **Tested on the dev server:** the Postgres dump/restore procedure and its
  commands (17 → 18, with identical row counts), and Vault 2.0.4 → 2.2.2.
- **Not tested:** doing all of it in a single jump from 1.0.4. On the dev
  server, Vault and Postgres were upgraded at different times, starting from
  1.1.0. If you can, rehearse this runbook on a copy of production data
  first.

## Conventions

Every command runs on the production server, from the directory holding the
production compose file and `.env`. `DC` is your production compose command:

```bash
DC="docker compose -f docker-compose.yml -f docker-compose.prod.yml"   # adjust to your file names
```

## A. Preparation (no downtime)

1. **Confirm the current version is 1.0.4:**
   ```bash
   $DC exec bff node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>r.json()).then(console.log)"
   ```

2. **Edit the production compose file.** The safest way is to compare it
   against `docker-compose.yml` at tag `v1.2.0`.

   | Service | From | To |
   |---|---|---|
   | `postgres`, `postgres-backup` | `postgres:17-alpine` | `postgres:18-alpine` |
   | `vault`, `vault-init-permissions` | `hashicorp/vault:2.0.4` | `hashicorp/vault:2.2.2` |
   | `vault-backup` | `alpine:3.22` | `alpine:3.24` |
   | `prometheus` | `prom/prometheus:v3.7.3` | `prom/prometheus:v3.16.0` |
   | 10 app services (`frontend`, `bff`, `auth`, `rbac`, `aggregator`, `collector-*`) | `…:1.0.4` | `…:1.2.0` |

   Also:
   - `postgres` volume: change `pgdata:/var/lib/postgresql/data` to
     `pgdata18:/var/lib/postgresql`.
   - `postgres-backup` tmpfs `target`: change `/var/lib/postgresql/data` to
     `/var/lib/postgresql`.
   - Add `pgdata18:` to the top-level `volumes:` block. **Keep `pgdata:`
     declared**: it holds the 17 data and is the rollback path.
   - `rbac` environment: add `HEALTH_CHECK_TZ: ${HEALTH_CHECK_TZ:-Asia/Jakarta}`
     (optional).

3. **Update `.env`:**
   - Set `CIRRUS_VERSION=1.2.0`, if your compose file uses it.
   - Confirm `DEV_LOGIN_ENABLED=false`.
   - Set `HEALTH_CHECK_TZ` only if production isn't on `Asia/Jakarta`.

4. **Pre-pull every image,** so the maintenance window isn't spent
   downloading:
   ```bash
   $DC pull
   ```

## B. Maintenance window

5. **Stop the app services.** Postgres, Vault and the backup sidecars keep
   running.
   ```bash
   $DC stop frontend bff auth rbac aggregator \
     collector-aws collector-gcp collector-alibaba collector-oci collector-biznet
   ```

6. **Back up Postgres and Vault.** These are still the 1.0.4 containers,
   because nothing has been recreated yet.
   ```bash
   # Postgres: custom-format dump
   $DC exec postgres-backup sh -c \
     'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -h postgres -U cirrus -d cirrus -Fc -f /backups/pre-1.2.0.dump'

   # Vault: restarting the sidecar takes a fresh tar of the vault-file volume right away
   $DC restart vault-backup && sleep 5 && sudo ls -lt backups/vault | head -2
   ```
   **Copy both files off the server** (`backups/postgres/pre-1.2.0.dump` and
   the newest `backups/vault/vault-file-*.tar.gz`). Also confirm the Vault
   unseal keys from the `vault-init` volume are safely stored, for example in
   the password manager. The backup alone can't unseal Vault.

7. **Record row counts** to compare against after the restore:
   ```bash
   $DC exec postgres psql -U cirrus -d cirrus -c \
     "select (select count(*) from users) users, (select count(*) from cloud_connections) conns,
             (select count(*) from user_cloud_accounts) assign, (select count(*) from audit_log) audit"
   ```

8. **Upgrade Vault.** This is in place: the data stays in `vault-file`.
   ```bash
   $DC up -d vault-init-permissions vault
   $DC exec vault vault status        # expect: Version 2.2.2, Sealed false
   ```

9. **Start Postgres 18 on the new, empty volume, then restore:**
   ```bash
   $DC up -d --no-deps postgres
   $DC exec postgres psql -U cirrus -d cirrus -tAc "select version()"   # expect: PostgreSQL 18.x

   docker run --rm --network container:$($DC ps -q postgres) \
     -v "$PWD/backups/postgres:/backups:ro" \
     --env-file <(grep '^POSTGRES_PASSWORD=' .env | sed 's/^POSTGRES_PASSWORD=/PGPASSWORD=/') \
     postgres:18-alpine \
     pg_restore -h 127.0.0.1 -U cirrus -d cirrus --no-owner --exit-on-error /backups/pre-1.2.0.dump
   ```
   Re-run the query from step 7. **The counts must match exactly.** If they
   don't, stop here and roll back.

10. **Start everything:**
    ```bash
    $DC up -d
    $DC ps                                    # every service with a healthcheck: (healthy)
    $DC logs rbac | grep "migrations applied"
    ```

## C. Verification (on the production domain)

11. Every service reports `1.2.0` (same command as step 1, for `bff`, `auth`,
    `rbac`, `aggregator`).
12. Sign in with **a real Microsoft account** (required: msal-node 7). Then
    check the following:
    - Inventory: Refresh loads every provider.
    - Connections: open one and run Test Connection.
    - Users: the page loads.
    - Sign out with a single click returns you to the login screen.
13. The next day, check that the automatic backup was taken by the new
    version:
    ```bash
    sudo sh -c 'gunzip -c $(ls -t backups/postgres/cirrus-*.sql.gz | head -1) | grep "Dumped by"'   # 18.x
    ```

## Rollback

- **Failure before step 8.** Nothing has changed yet: restore the old compose
  file and `.env`, then run `$DC up -d`.

- **Postgres problem (steps 9–10).** Point `postgres` back to
  `postgres:17-alpine` with volume `pgdata:/var/lib/postgresql/data`, point
  `postgres-backup` back to 17 with its old tmpfs target, then run
  `$DC up -d`. The 17 data in `pgdata` was never touched. The app services
  can't go back on their own, because 1.2.0 expects Vault 2.2.2 — see the
  next bullet if you need to.

- **Vault problem (after step 8).** Vault can't simply be downgraded:
  restore the backup taken in step 6 into the volume, then start 2.0.4 again.
  It unseals with the same keys from `vault-init`.
  ```bash
  $DC stop vault
  docker run --rm -v <project>_vault-file:/data -v "$PWD/backups/vault:/backup:ro" alpine:3.24 \
    sh -c 'rm -rf /data/* /data/.[!.]* 2>/dev/null; tar -xzf /backup/vault-file-<timestamp>.tar.gz -C /data'
  # set vault / vault-init-permissions back to hashicorp/vault:2.0.4, then:
  $DC up -d vault-init-permissions vault && $DC exec vault vault status
  ```
  `<project>` is the Compose project name; `docker volume ls | grep
  vault-file` shows it. Unless the problem is Vault itself, fixing forward
  is usually safer than a full rollback.

## Afterwards

After 1–2 weeks of stable running, remove the old Postgres 17 volume and
delete the `pgdata:` line from the compose file:

```bash
docker volume rm <project>_pgdata
```
