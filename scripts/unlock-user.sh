#!/usr/bin/env bash
# Unlock one locked user from the server (owner 03-12, M10; docs/operations.md "Locked accounts").
#
#   ENV_FILE=/etc/albert/albert.env scripts/unlock-user.sh <username> "<reason, at least 10 characters>"
#
# Needs shell access to the server: there is no web route behind it. Runs dist/unlock-user.js in a one-off api
# container (same image and env as the running API). Acts as SYSTEM; the reason goes into the audit trail and
# the authentication log. Refuses an unknown user or one who is not locked. Prints nothing secret.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo 'Usage: ENV_FILE=<env file> scripts/unlock-user.sh <username> "<reason>"' >&2
  exit 2
fi
: "${ENV_FILE:?ENV_FILE must name the production env file}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"

username="$1"
shift
exec docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" run --rm --no-deps api node dist/unlock-user.js "$username" "$*"
