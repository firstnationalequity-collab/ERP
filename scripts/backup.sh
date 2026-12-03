#!/usr/bin/env bash
# Albert ERP database backup (M10; docs/operations.md "Backups").
#
#   DATABASE_URL=postgres://user:pass@host:5432/albert_erp \
#   BACKUP_DIR=/var/backups/albert BACKUP_RETENTION_DAYS=30 scripts/backup.sh
#
# Writes BACKUP_DIR/albert_erp_<UTC timestamp>.dump (pg_dump custom format, compressed) and a .sha256 beside
# it, checks that pg_restore can read the archive, then deletes backups older than BACKUP_RETENTION_DAYS
# (never the one just written). Needs pg_dump / pg_restore of the server's major version (16), e.g. run it
# in the postgres:16 image. Prints no connection string and no password. Exit code 0 only when all is well.
set -euo pipefail
umask 077

: "${DATABASE_URL:?DATABASE_URL must be set (the database to back up)}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/albert}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"
BACKUP_PREFIX="${BACKUP_PREFIX:-albert_erp}"

if ! [[ "$BACKUP_RETENTION_DAYS" =~ ^[0-9]+$ ]] || [ "$BACKUP_RETENTION_DAYS" -lt 1 ]; then
  echo "BACKUP_RETENTION_DAYS must be a whole number of days, at least 1" >&2
  exit 2
fi
if ! [[ "$BACKUP_PREFIX" =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo "BACKUP_PREFIX may contain only letters, digits, _ and -" >&2
  exit 2
fi

mkdir -p "$BACKUP_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
name="${BACKUP_PREFIX}_${stamp}.dump"
final="$BACKUP_DIR/$name"
partial="$final.partial"
trap 'rm -f "$partial"' EXIT

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) backup: $*"; }

log "starting $name"
# Custom format: compressed, restorable table by table, read by pg_restore only.
pg_dump --dbname="$DATABASE_URL" --format=custom --compress=6 --no-password --file="$partial"

# The archive must be readable before it counts as a backup.
pg_restore --list "$partial" > /dev/null

mv "$partial" "$final"
( cd "$BACKUP_DIR" && sha256sum "$name" > "$name.sha256" )
size="$(du -h "$final" | cut -f1)"
log "written $final ($size), checksum $(cut -d' ' -f1 < "$final.sha256")"

# Retention: delete this prefix's backups (and their checksums) older than N days, never the newest.
deleted=0
while IFS= read -r -d '' old; do
  [ "$old" = "$final" ] && continue
  rm -f -- "$old" "$old.sha256"
  deleted=$((deleted + 1))
done < <(find "$BACKUP_DIR" -maxdepth 1 -type f -name "${BACKUP_PREFIX}_*.dump" -mtime "+$((BACKUP_RETENTION_DAYS - 1))" -print0)
log "retention ${BACKUP_RETENTION_DAYS} days: $deleted old backup(s) deleted"
log "done"
