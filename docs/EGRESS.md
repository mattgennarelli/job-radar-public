# Egress budget (Supabase)

Plan quota 5.5 GB per billing cycle (cycle day = `EGRESS_CYCLE_DAY`, default 26). Target: < 150 MB per daily run, < 4 GB per cycle.

**Meter.** `apps/worker/src/db.ts` counts bytes received on every Postgres socket and attributes them to the current stage
(`ingest`, `extract`, `match`, `prune`, `deliver`, `sheet`, or the CLI command name). Every `cli.ts` run writes one `egress_log` row
(`kind` = `daily` | `deliver` | `tool:<command>`, `bytes`, `by_stage`) and prints `[egress] …` to stderr. The daily row in `runs.stats.egress` has the stage split.

**Alerts** (`apps/worker/src/egress.ts`, once per day each): a run over 250 MB; a cycle on pace for more than 4 GB.
**Hard stop:** once the cycle is past 3.5 GB, dry-runs, previews, re-verifies, reports and other tool commands refuse to run (`--force-egress` overrides) and the daily skips `prune`.
Delivery and the daily pipeline are never blocked by the guard.

**Rules for queries** (this is what keeps a run small):
- Bulk loads over open postings select slim columns: `slimFacts("e")` (facts without the 57 MB of requirement text, plus `yoe_text`, the years the requirement text states) and never `description`.
- `description` and `facts.requirements` are loaded only for postings that are being verified or extracted (`loadFull` in pipeline.ts, `selectPending` in extract.ts); the digest query takes `left(description, 900)`.
- Filter and join in SQL (prune looks only at rows that still have text).
- Never add a `select *` / full-table read to a daily or hourly path; compare the `[egress]` line before and after.

Before the first run of a new cycle: `psql "$SUPABASE_DATABASE_URL" -f supabase/migrations/0017_egress_log.sql` (until it exists the guard is off and nothing is logged).

## Pause / resume (Nov 2026 overage)
Paused 2026-11-23 until the quota refills on 2026-11-26: repo variables `PIPELINE_ENABLED` and `DELIVERY_ENABLED` = false **and** the two pg_cron jobs deactivated (the cron dispatches via `workflow_dispatch`, which ignores those variables, so the variables alone do not stop it).
Resume: apply `0017_egress_log.sql` to the hosted DB, re-seed (`seed-users --supabase-auth --no-backfill`), then
```bash
gh variable set PIPELINE_ENABLED --body true && gh variable set DELIVERY_ENABLED --body true
psql "$SUPABASE_DATABASE_URL" -c "select cron.alter_job(1, active := true), cron.alter_job(2, active := true)"
```
