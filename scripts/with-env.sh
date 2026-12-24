#!/usr/bin/env bash
# Run a command with .env loaded into ITS environment only, and everything it prints filtered so no secret value can reach a terminal,
# log or transcript. Never `cat`, `source`, `export` or echo .env yourself; use this instead:
#   scripts/with-env.sh pnpm --filter @job-radar/worker exec tsx src/cli.ts deliver --dry-run
set -uo pipefail
cd "$(dirname "$0")/.."
exec node scripts/run-redacted.mjs "$@"
