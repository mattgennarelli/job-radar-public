#!/usr/bin/env bash
# Compare the next digest each user would get under two git refs, on the same data. The hosted database is only read:
# the rows delivery needs are copied into a throwaway local Postgres, and both versions select from a copy of it.
# Nothing is sent, no model is called. Real data: output goes to private/compare/ and the local cluster is removed on exit.
#   scripts/compare-digest/run.sh [base-ref] [new-ref] [now]      default: main web-app <tomorrow 12:05 UTC>
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BASE=${1:-main}; NEW=${2:-web-app}; NOW=${3:-$(date -u -v+1d +%Y-%m-%dT12:05:00Z)}
PGBIN=${PGBIN:-/opt/homebrew/opt/postgresql@17/bin}
export LC_ALL=en_US.UTF-8
PORT=${COMPARE_PGPORT:-5434}
T=$(mktemp -d /tmp/jrcmp.XXXXXX)
trap '"$PGBIN/pg_ctl" -D "$T/pg" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$T"' EXIT
OUT="$ROOT/private/compare"; mkdir -p "$OUT"

"$PGBIN/initdb" -D "$T/pg" -U postgres -A trust >/dev/null
"$PGBIN/pg_ctl" -D "$T/pg" -o "-p $PORT -k $T -c listen_addresses=localhost" -l "$T/log" -w start >/dev/null || { cat "$T/log"; exit 1; }
PSQL="$PGBIN/psql -q -v ON_ERROR_STOP=1 -h $T -p $PORT -U postgres"
LOCAL="postgres://postgres@localhost:$PORT"

# the new ref's schema (its migrations only add to the old one, so the old code runs on it too)
mkdir "$T/base" "$T/new"
git -C "$ROOT" archive "$BASE" | tar -x -C "$T/base"
git -C "$ROOT" archive "$NEW" | tar -x -C "$T/new"
$PSQL -d postgres -c "create database snapshot"
$PSQL -d snapshot -f "$T/new/supabase/tests/local_auth_stub.sql"
for f in "$T/new"/supabase/migrations/*.sql; do $PSQL -d snapshot -f "$f" >/dev/null; done

(cd "$ROOT/apps/worker" && SNAPSHOT_DB="$LOCAL/snapshot" ENV_FILE="$ROOT/.env" NODE_PATH="$ROOT/apps/worker/node_modules" \
  pnpm exec tsx "$ROOT/scripts/compare-digest/snapshot.mts") | tee "$OUT/report.txt"

for side in base new; do
  $PSQL -d postgres -c "create database $side template snapshot"
  (cd "$T/$side" && pnpm install --offline --frozen-lockfile --silent >/dev/null)
  cp "$ROOT/scripts/compare-digest/select.ts" "$T/$side/apps/worker/compare-select.ts"
  (cd "$T/$side/apps/worker" && env -u ANTHROPIC_API_KEY COMPARE_DB="$LOCAL/$side" COMPARE_NOW="$NOW" COMPARE_OUT="$OUT/$side.json" pnpm exec tsx compare-select.ts >/dev/null)
done

node "$ROOT/scripts/compare-digest/report.mjs" "$OUT/base.json" "$OUT/new.json" "$BASE" "$NEW" "$NOW" | tee -a "$OUT/report.txt"
