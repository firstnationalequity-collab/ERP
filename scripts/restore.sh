#!/usr/bin/env bash
# Albert ERP database restore (M10; docs/operations.md "Restore").
#
#   RESTORE_DATABASE_URL=postgres://user:pass@host:5432/albert_erp_restored scripts/restore.sh <file.dump>
#
# Restores a backup made by scripts/backup.sh into an EMPTY database (create it first). Refuses when:
#   - the .sha256 beside the dump is missing or does not match (a damaged or altered backup is never restored);
#   - the target database already holds the ERP schema (never restores over live data).
# One transaction: either the whole backup is restored or nothing is. Audit triggers come back with the schema.
# Prints no connection string and no password.
set -euo pipefail

dump="${1:?usage: restore.sh <backup .dump file>}"
: "${RESTORE_DATABASE_URL:?RESTORE_DATABASE_URL must be set (an empty database to restore into)}"

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) restore: $*"; }

[ -f "$dump" ] || { echo "No such backup file: $dump" >&2; exit 2; }
sum="$dump.sha256"
[ -f "$sum" ] || { echo "Checksum file $sum is missing: refusing to restore an unverified backup" >&2; exit 3; }

expected="$(cut -d' ' -f1 < "$sum")"
actual="$(sha256sum "$dump" | cut -d' ' -f1)"
if [ "$expected" != "$actual" ]; then
  echo "Checksum mismatch for $dump: the backup is damaged or was changed. Not restored." >&2
  exit 3
fi
log "checksum ok ($actual)"

existing="$(psql "$RESTORE_DATABASE_URL" --no-password -tAX -c "SELECT count(*) FROM information_schema.schemata WHERE schema_name = 'core'")"
if [ "$existing" != "0" ]; then
  echo "The target database already has the ERP schema: restore only into a new, empty database." >&2
  exit 4
fi

log "restoring $(basename "$dump")"
pg_restore --dbname="$RESTORE_DATABASE_URL" --no-password --exit-on-error --single-transaction --no-owner --no-privileges "$dump"

migrations="$(psql "$RESTORE_DATABASE_URL" --no-password -tAX -c 'SELECT count(*) FROM core.schema_migrations')"
latest="$(psql "$RESTORE_DATABASE_URL" --no-password -tAX -c 'SELECT max(name) FROM core.schema_migrations')"
log "restored: $migrations migrations applied, latest $latest"
log "next: point a staging API at it and open /api/v1/ready (docs/operations.md)"
