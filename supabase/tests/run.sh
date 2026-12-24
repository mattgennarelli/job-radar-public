#!/usr/bin/env bash
# Spins up a throwaway Postgres 17 (+pgvector) cluster, applies stub + migrations, runs RLS tests, tears down.
# Does not touch any running Postgres. Override PGBIN for a different install.
set -euo pipefail
cd "$(dirname "$0")/.."
PGBIN=${PGBIN:-/opt/homebrew/opt/postgresql@17/bin}
export LC_ALL=en_US.UTF-8
PORT=${TEST_PGPORT:-5433}
DIR=$(mktemp -d /tmp/jrpg.XXXXXX)  # short path: unix socket paths are length-limited
trap '"$PGBIN/pg_ctl" -D "$DIR" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$DIR"' EXIT
"$PGBIN/initdb" -D "$DIR" -U postgres -A trust >/dev/null
"$PGBIN/pg_ctl" -D "$DIR" -o "-p $PORT -k $DIR -c listen_addresses=''" -l "$DIR/log" -w start >/dev/null || { cat "$DIR/log"; exit 1; }
export PGHOST="$DIR" PGPORT=$PORT PGUSER=postgres
PSQL="$PGBIN/psql -q -v ON_ERROR_STOP=1"
$PSQL -d postgres -c "create database job_radar_test"
$PSQL -d job_radar_test -f tests/local_auth_stub.sql
for f in migrations/*.sql; do $PSQL -d job_radar_test -f "$f"; done
$PSQL -d job_radar_test -f tests/rls.test.sql
$PSQL -d job_radar_test -f tests/grants.test.sql
