#!/usr/bin/env bash
# Restore test (M10 Done-when: "restore from backup tested"). Run monthly in production and in CI on every push.
#
#   SOURCE_DATABASE_URL=postgres://user:pass@host:5432/albert_erp scripts/restore-test.sh
#
# 1. backup.sh backs up SOURCE into a temporary folder;
# 2. a scratch database albert_restore_check_<timestamp> is created on the same server
#    (ADMIN_DATABASE_URL, default: the source URL pointed at the "postgres" database; needs CREATEDB);
# 3. restore.sh restores the backup into it (checksum verified first);
# 4. every table's row count, the migrations, the triggers (audit trail and guards) and the CHECK / FK
#    constraints must equal the source's;
# 5. the restored audit trail must still refuse an UPDATE (it is append-only);
# 6. the scratch database is dropped (only a database whose name this script made, never another).
# Exit code 0 = restore works. Prints no connection string and no password.
set -euo pipefail

: "${SOURCE_DATABASE_URL:?SOURCE_DATABASE_URL must be set (the database to back up)}"
here="$(cd "$(dirname "$0")" && pwd)"
base="${SOURCE_DATABASE_URL%%\?*}"
ADMIN_DATABASE_URL="${ADMIN_DATABASE_URL:-${base%/*}/postgres}"
scratch="albert_restore_check_$(date -u +%Y%m%d%H%M%S)"
scratch_url="${base%/*}/$scratch"
workdir="$(mktemp -d)"

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) restore-test: $*"; }
q() { psql "$1" --no-password -tAX -v ON_ERROR_STOP=1 -c "$2"; }

cleanup() {
  rm -rf "$workdir"
  # Drop only the scratch database this run created (its name is fixed above, never taken from input).
  psql "$ADMIN_DATABASE_URL" --no-password -qX -c "DROP DATABASE IF EXISTS \"$scratch\" WITH (FORCE)" > /dev/null 2>&1 || true
}
trap cleanup EXIT

log "1/5 backup of the source"
DATABASE_URL="$SOURCE_DATABASE_URL" BACKUP_DIR="$workdir" BACKUP_RETENTION_DAYS=1 BACKUP_PREFIX=restore_test bash "$here/backup.sh" > /dev/null
dump="$(ls "$workdir"/restore_test_*.dump)"

log "2/5 scratch database $scratch"
q "$ADMIN_DATABASE_URL" "CREATE DATABASE \"$scratch\"" > /dev/null

log "3/5 restore"
RESTORE_DATABASE_URL="$scratch_url" bash "$here/restore.sh" "$dump" > /dev/null

log "4/5 compare source and restored copy"
# Exact row count of every table in the ERP schemas (and pg-boss), as one sorted text.
counts_sql="
  SELECT string_agg(t, E'\n' ORDER BY t) FROM (
    SELECT format('%s.%s=%s', table_schema, table_name,
                  (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text) AS t
      FROM information_schema.tables
     WHERE table_type = 'BASE TABLE'
       AND table_schema IN ('core','master','inv','sales','purch','qc','prod','qa','fin','pgboss')
  ) x"
objects_sql="
  SELECT concat_ws(' ',
    'triggers=' || (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal),
    'constraints=' || (SELECT count(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
                        WHERE n.nspname IN ('core','master','inv','sales','purch','qc','prod','qa','fin')),
    'functions=' || (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                      WHERE n.nspname IN ('core','master','inv','sales','purch','qc','prod','qa','fin')),
    'indexes=' || (SELECT count(*) FROM pg_indexes WHERE schemaname IN ('core','master','inv','sales','purch','qc','prod','qa','fin')),
    'migrations=' || (SELECT count(*) FROM core.schema_migrations))"

src_counts="$(q "$SOURCE_DATABASE_URL" "$counts_sql")"
dst_counts="$(q "$scratch_url" "$counts_sql")"
src_objects="$(q "$SOURCE_DATABASE_URL" "$objects_sql")"
dst_objects="$(q "$scratch_url" "$objects_sql")"

fail=0
if [ "$src_counts" != "$dst_counts" ]; then
  echo "Row counts differ between source and restore:" >&2
  diff <(echo "$src_counts") <(echo "$dst_counts") >&2 || true
  fail=1
fi
if [ "$src_objects" != "$dst_objects" ]; then
  echo "Schema objects differ: source [$src_objects] restored [$dst_objects]" >&2
  fail=1
fi
tables="$(echo "$src_counts" | grep -c '=' || true)"
rows="$(echo "$src_counts" | awk -F= '{s+=$2} END {print s+0}')"

log "5/5 audit trail still append-only in the restored copy"
if psql "$scratch_url" --no-password -qtAX -v ON_ERROR_STOP=1 -c "UPDATE core.audit_log SET table_name = table_name WHERE id = (SELECT min(id) FROM core.audit_log)" > /dev/null 2>&1; then
  if [ "$(q "$scratch_url" 'SELECT count(*) FROM core.audit_log')" != "0" ]; then
    echo "The restored core.audit_log accepted an UPDATE: its guard trigger is missing" >&2
    fail=1
  fi
fi

if [ "$fail" -ne 0 ]; then
  log "FAILED"
  exit 1
fi
log "OK: $tables tables, $rows rows, $dst_objects — identical after restore"
