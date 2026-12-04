# Runbook: upgrade production from 1.2.0 to 1.3.0

For production deployments that pull the published images from GHCR
(`ghcr.io/hafizhasyari/cirrus/<service>:<version>`) with their own compose
file. It upgrades from **1.2.0** to **1.3.0** (see `CHANGELOG.md`, section
1.3.0).

**Production still on 1.0.4?** Run
[`upgrade-1.0.4-to-1.2.0.md`](upgrade-1.0.4-to-1.2.0.md) first. It includes
the PostgreSQL 17 → 18 data migration, which this runbook assumes is already
done.

**Downtime: about a minute** while the 10 app containers are recreated.
No maintenance window is needed.

## What changes

| Change | Risk | Handled in |
|---|---|---|
| The 10 app images go from `1.2.0` to `1.3.0` | Low. Only the image tags change, and this release was verified on the dev server. | Steps 2–5 |
| Inventory now shows cached data first, then refreshes it. Cached data is kept for 24h instead of 15 min. | Low. The Redis data format is the same, so you don't need to clear the cache in either direction. | — |
| The inventory stream gains a new kind of frame | Low and cosmetic. A browser tab still running the old 1.2.0 frontend can show an over-counted "Refreshing X/Y" until the page is reloaded. | Step 6 |

**Unchanged from 1.2.0:** the compose file except the app image tags, the
infrastructure images (`postgres`, `redis`, `vault`, `prometheus`, the backup
sidecars), the bind-mounted config (`vault/`, `backup/`, `prometheus/`),
environment variables, and the database schema (no new migrations).

## Conventions

Run every command on the production server, from the directory that holds
the production compose file and `.env`. `DC` is your production compose
command:

```bash
DC="docker compose -f docker-compose.yml -f docker-compose.prod.yml"   # adjust to your file names
```

## A. Preparation

1. **Confirm the current version is 1.2.0:**
   ```bash
   $DC exec bff node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>r.json()).then(console.log)"
   ```
   If it reports something other than `1.2.0`, stop and use the right
   runbook.

2. **Point the 10 app services at 1.3.0.** These are `frontend`, `bff`,
   `auth`, `rbac`, `aggregator`, and the `collector-*` services.
   - If your compose file uses `${CIRRUS_VERSION}` in the image tags, set
     `CIRRUS_VERSION=1.3.0` in `.env`.
   - Otherwise, change `…:1.2.0` to `…:1.3.0` in the compose file.

   Change nothing else. While you have `.env` open, confirm
   `DEV_LOGIN_ENABLED=false`.

3. **Pre-pull the images:**
   ```bash
   $DC pull frontend bff auth rbac aggregator \
     collector-aws collector-gcp collector-alibaba collector-oci collector-biznet
   ```

4. **Optional: take a fresh database dump** before the upgrade. This release
   doesn't touch the database, but a dump is cheap insurance.
   ```bash
   $DC exec postgres-backup sh -c \
     'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -h postgres -U cirrus -d cirrus -Fc -f /backups/pre-1.3.0.dump'
   ```

## B. Upgrade

5. **Recreate the app services.** Postgres, Redis, Vault and the sidecars
   keep running, because their configuration hasn't changed.
   ```bash
   $DC up -d
   $DC ps          # every service with a healthcheck: (healthy)
   ```
   Only the 10 app containers should show as recreated. If Compose also
   recreates `postgres`, `redis` or `vault`, the compose file has changes
   beyond the image tags. Check what changed before you continue.

## C. Verification (on the production domain)

6. Every Node service reports `1.3.0`. Use the same command as step 1, for
   `bff`, `auth`, `rbac` and `aggregator`. Ask anyone with Cirrus already
   open to **reload the page**.
7. Sign in with a real Microsoft account. The sidebar shows `v1.3.0`.
8. **Inventory:**
   - The first load shows VMs and "Refreshing X/Y connections…" counts up
     to Y, then disappears.
   - Reload the page a few minutes later: the rows appear **immediately**
     and then refresh in place. This is the new behaviour.
   - Click Refresh several times quickly: only one refresh runs, and the
     counter never goes past Y.
9. **Connections:** open one and run Test Connection.
10. **Users:** the page loads.

## Rollback

Nothing in this release changes stored data, so rolling back only means
switching the image tags back.

1. Set the 10 app images back to `1.2.0`, either through `CIRRUS_VERSION` or
   the compose file.
2. Run `$DC up -d`, then `$DC ps`.

The Redis cache written by 1.3.0 also works with 1.2.0. The only difference
is that its entries live for up to 24h. When a provider is failing, 1.2.0
can therefore show older cached rows than it normally would. These rows are
still marked "Stale". If you'd rather not have that, clear the cache once;
the next load fetches from every provider:

```bash
$DC exec redis sh -c "redis-cli --scan --pattern 'inventory:*' | xargs -r redis-cli del"
```
