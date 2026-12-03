# Operations guide: Albert Pharma ERP

For the people who host and run the system (company IT or the hosting partner). Business users need none of this.
Staging and production run the **same images**; only the environment differs.

## 1. What runs

| Service | Image | Notes |
| --- | --- | --- |
| `web` | `apps/web/Dockerfile` (nginx, non-root, port 8080) | Serves the web app and passes `/api` to the API. Put your TLS proxy / load balancer in front of it. |
| `api` | `apps/api/Dockerfile` (Node 26, non-root user `albert`) | Not published; reached only through `web`. Attachments in the `storage` volume. Background jobs (nightly expiry / retest, FBR) run inside it. |
| `db` | `postgres:16` | Data in the `pgdata` volume. A managed PostgreSQL 16 with point-in-time recovery may replace it (set `DATABASE_URL`). |
| `backup` | `postgres:16` running `scripts/backup.sh` nightly | Writes to the `backups` volume. Copy it off the host (section 5). |

Run **one** `api` container. Rate limits and the job scheduler are per process; a second replica needs a shared rate-limit store first.

Probes: `GET /api/v1/health` (alive) and `GET /api/v1/ready` (200 only when the database answers, all migrations are applied and the job queue runs; 503 otherwise). Route traffic only on `ready`.

## 2. Secrets and settings

All configuration is environment variables. Keep them in a file **outside the repository** (for example `/etc/albert/prod.env`, mode 600, owned by root), or in your platform's secret store. Never commit them.

| Variable | What | Production rule (the API refuses to start otherwise) |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://user:password@db:5432/albert_erp` | Set; not a default password; not a `_test` database |
| `POSTGRES_USER`, `POSTGRES_PASSWORD` | For the `db` container | Same user and password as in `DATABASE_URL` |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Token signing keys | Two different random values: `openssl rand -base64 48` |
| `CORS_ORIGIN` | Browser origins allowed to call the API | Leave **empty** with this compose file (web and API share one origin). Otherwise exact `https://` origins, comma separated |
| `TRUST_PROXY_HOPS` | Proxies in front of the API | nginx + your TLS proxy = `2`. Wrong values make every user share one IP for rate limits |
| `FBR_MODE` | `off`, `sandbox` or `production` | Must be set. Not `off` → `FBR_BASE_URL` (https) and `FBR_TOKEN` are required |
| `INITIAL_ADMIN_PASSWORD` | First admin's password | Only for the one `bootstrap-admin` run, then remove it |
| `DEV_DEMO_PASSWORD` | Demo users | Must **not** be set in production |
| `BACKUP_RETENTION_DAYS` | Days of nightly backups kept on the host | Default 30 |
| `RATE_*`, `BODY_LIMIT`, `LOG_LEVEL` | Optional tuning | Defaults in `.env.example` |

## 3. First installation

```sh
export ENVFILE=/etc/albert/prod.env
docker compose -f docker-compose.prod.yml --env-file $ENVFILE build
docker compose -f docker-compose.prod.yml --env-file $ENVFILE up -d db
docker compose -f docker-compose.prod.yml --env-file $ENVFILE run --rm api node dist/migrate.js
docker compose -f docker-compose.prod.yml --env-file $ENVFILE run --rm api node dist/seed-reference.js
# Once only. Put INITIAL_ADMIN_PASSWORD in the env file for this one command, then delete it from the file:
docker compose -f docker-compose.prod.yml --env-file $ENVFILE run --rm api node dist/bootstrap-admin.js
docker compose -f docker-compose.prod.yml --env-file $ENVFILE up -d
curl -fsS https://<your-domain>/api/v1/ready
```

- The reference seed creates roles, permission keys, number series, approval rules, the placeholder chart of accounts and tax codes. It creates **no users** and is safe to run again.
- `bootstrap-admin` creates user `admin` (System Admin only), who must change the password at first sign-in. It refuses once any administrator exists and prints no password.
- The first QA Manager cannot be made in the app (QA role changes need a QA Manager's countersignature):
  `docker compose ... run --rm api node dist/bootstrap-qa-manager.js --user <employee code> --reason "<why>"`
  The user must exist first (created by the admin) and must not hold an admin role.
- Then: admin creates users and roles in the app; Finance replaces the PLACEHOLDER accounts and tax codes; Management enters the company name, address and DRAP licence in Settings.

## 4. Upgrades and migrations

1. Take a backup (section 5) and confirm the `.sha256` file is written.
2. Build or pull the new images.
3. `docker compose ... run --rm api node dist/migrate.js` (applies only new migration files, each in its own transaction; a failure rolls that file back and stops).
4. `docker compose ... run --rm api node dist/seed-reference.js` (adds new permission keys and series; never removes anything. If it stops with a role-drift message, send it to the project owner: do not edit roles to make it pass).
5. `docker compose ... up -d` and check `/api/v1/ready` returns 200. A 503 with `migrations: fail` means step 3 was skipped or the database is newer than the image.

Migrations are never edited or rolled back in place. To undo an upgrade, restore the backup from step 1 into a new database (section 6).

## 5. Backups

- The `backup` service runs `scripts/backup.sh` every night at 00:30 Asia/Karachi (`BACKUP_AT_UTC`, default 19:30 UTC). Each run writes `albert_erp_<UTC time>.dump` (pg_dump custom format, compressed) and `<file>.sha256`, checks that the archive can be read, and deletes backups older than `BACKUP_RETENTION_DAYS` (never the newest).
- Run one by hand: `docker compose ... run --rm --entrypoint bash backup /scripts/backup.sh`.
- **Copy the `backups` volume off the host every day** (another region or provider, encrypted). A backup on the same disk as the database does not survive the loss of that disk.
- Back up the `storage` volume (attachments, CoA, BMR, invoice PDFs) on the same schedule. Each stored file's SHA-256 is in the database; a changed file is refused (`FILE_INTEGRITY_FAILED`).
- A managed PostgreSQL with point-in-time recovery is better than nightly dumps alone; keep the nightly dumps as well.

## 6. Restore

Restore into a **new, empty database**, never over the live one:

```sh
# 1. Stop the API so nothing writes while you switch.
docker compose ... stop api
# 2. Create an empty database, e.g. albert_erp_restored.
docker compose ... exec db createdb -U "$POSTGRES_USER" albert_erp_restored
# 3. Restore (checks the .sha256 first; refuses a damaged backup or a database that already has the ERP schema).
docker compose ... run --rm -e RESTORE_DATABASE_URL=postgres://user:pass@db:5432/albert_erp_restored \
  --entrypoint bash backup /scripts/restore.sh /backups/albert_erp_<time>.dump
# 4. Point DATABASE_URL at albert_erp_restored, start the API, check /api/v1/ready.
```

Record each real restore (date, backup file, reason, who) in the QA change-control log: the ERP is a GMP record system.

**Restore test.** CI runs `scripts/restore-test.sh` on every push. Run it monthly against production as well (it backs up, restores into a scratch database it creates, compares every table's row count, triggers and constraints, checks the audit trail is still append-only, then drops only that scratch database):

```sh
docker compose ... run --rm -e SOURCE_DATABASE_URL="$DATABASE_URL" --entrypoint bash backup /scripts/restore-test.sh
```

The database user needs `CREATEDB` for this. Keep the output as the evidence for the M10 / GMP restore check.

## 7. Rotating secrets

| Secret | How | Effect |
| --- | --- | --- |
| `JWT_REFRESH_SECRET` / `JWT_ACCESS_SECRET` | New random values in the env file, `up -d api` | Everyone signs in again; nothing else changes. Do it at once if a secret may have leaked, otherwise yearly |
| Database password | `ALTER ROLE <user> PASSWORD '...'` in psql, then update `DATABASE_URL` / `POSTGRES_PASSWORD`, `up -d api backup` | Short API restart |
| `FBR_TOKEN` | Issue a new token in the PRAL portal, update the env file, `up -d api` | Submissions waiting retry use the new token |
| Admin passwords | In the app (Change password, or another admin's Reset password) | Forced change at next sign-in after a reset |

## 8. Users and accounts (in the app)

- **Create users:** Admin → Users → New user (employee code as username). The new user must change the password at first sign-in. Roles: Admin → Roles; nobody changes their own roles; roles holding QC / QA keys need a QA Manager's countersignature.
- **Locked accounts:** 5 wrong passwords (sign-in or e-signature) lock an account until an admin unlocks it: Admin → Users → Unlock. Every unlock is in the authentication log.
- **Forgotten password:** Admin → Users → Reset password (forced change at next sign-in). Admins cannot reset their own.
- Keep **at least two** active admins, so a locked admin can be unlocked by the other.
- **Every admin locked (server access only):** `ENV_FILE=/path/to/albert.env scripts/unlock-user.sh <username> "<reason, at least 10 characters>"` from the folder holding `docker-compose.prod.yml`. It unlocks that one user and resets the failure count, as SYSTEM, with the reason in the audit trail (Admin → Audit, table core.users) and the authentication log (UNLOCK, `via: server-command`). It refuses a user that does not exist or is not locked and prints nothing secret. It does not change a password: use Reset password in the app afterwards if needed. Record each use in the IT log.
- "Too many attempts" (HTTP 429) is the rate limit: wait 15 minutes. It does not lock the account.
- Leavers: Admin → Users → Deactivate (never delete: their signatures stay on the records).

## 9. Logs

The API writes one JSON line per request to stdout (`docker compose logs api`): time, request id, method, path, status, duration, client IP and user id. No passwords, tokens, cookies, request bodies or query strings. A user who reports an error sees a request id; search the logs for it. Ship stdout to your log platform and keep it at least as long as your audit policy requires.
