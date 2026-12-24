import type pg from "pg";
import { egressReport, setEgressStage } from "./db.js";
import { nonEssentialAllowed } from "./egress.js";
import { pruneDescriptions } from "./prune.js";
import { LARGE_RUN_ROWS, runExtract, runExtractBatch, selectPending, type ExtractOpts, type ExtractStats } from "./extract.js";
import { ingestTotals, runIngest, type IngestOpts, type IngestStats } from "./ingest.js";
import type { Alerter } from "./mailer.js";
import { dryRunUser, type BatchVerifier } from "./pipeline.js";
import type { Embedder } from "./embed.js";
import { alertOnce, DEFAULT_DAILY_CAP_USD, spentToday } from "./ledger.js";

export interface StageFailure { stage: string; error: string }
export interface DailyReport { ingest?: IngestStats[]; extract?: ExtractStats; match: { email: string; ok: boolean; error?: string; verifiedNow?: number; stored?: number }[]; failures: StageFailure[] }

export interface DailyDeps {
  alert: Alerter;
  ingest: IngestOpts;
  extract: Omit<ExtractOpts, "dryRun">;
  batchVerifier: BatchVerifier;
  /** small steady-state runs go synchronous (a batch queue wait burns Actions minutes: one run sat 2.5h); big runs use the 50%-off batch API */
  verifier?: import("./pipeline.js").Verifier;
  syncMaxExtract?: number;
  syncMaxVerify?: number;
  embedder: Embedder | null;
  contactName?: string;
  /** hard daily LLM spend cap (USD, ET day, all stages incl. previews; confirmed one-time jobs excluded). Default 1.00 */
  capUsdPerDay?: number;
  /** each set-up user's share: the day's cap grows to users x this, so a new user never shrinks another's budget. Default 0.50 */
  usdPerUser?: number;
  dryRun?: boolean;
  only?: string[];
}

/** Run a stage; a failure is recorded and alerted, and later stages still run on whatever data exists. */
async function stage<T>(name: string, report: DailyReport, pool: pg.Pool, alert: Alerter, fn: () => Promise<T>): Promise<T | undefined> {
  setEgressStage(name.split(":")[0]!);
  try { return await fn(); }
  catch (e) {
    const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
    report.failures.push({ stage: name, error: msg.slice(0, 1500) });
    await alertOnce(pool, alert, `stage:${name}`, `stage failed: ${name}`, msg.slice(0, 3000));
    return undefined;
  }
}

/** ingest -> pre-filter + batch extract -> match + batch verify (per user). Per-user and per-source failures are isolated. */
export async function runDaily(pool: pg.Pool, d: DailyDeps): Promise<DailyReport> {
  const report: DailyReport = { match: [], failures: [] };
  // only accounts that finished onboarding take part
  const users = (await pool.query<{ email: string }>("select u.email from users u where u.status='active' and exists (select 1 from profiles p where p.user_id=u.id) and exists (select 1 from criteria c where c.user_id=u.id) order by u.email")).rows.filter((u) => !d.only?.length || d.only.includes(u.email));
  const cap = Math.max(d.capUsdPerDay ?? DEFAULT_DAILY_CAP_USD, (d.usdPerUser ?? DEFAULT_USD_PER_USER) * users.length);
  const remaining = async () => (d.dryRun ? Infinity : Math.max(0, cap - (await spentToday(pool))));
  let capHit = false;
  const noteCap = async (what: string) => {
    capHit = true;
    await alertOnce(pool, d.alert, "cap-hit", `daily LLM spend cap hit ($${cap.toFixed(2)})`, `${what}\nSpent today: $${(await spentToday(pool)).toFixed(2)}. Extract/verify stop for the rest of the day; today's digest is built from what is already verified. Raise cap_usd_per_day if you want more.`);
  };

  report.ingest = await stage("ingest", report, pool, d.alert, () => runIngest(pool, { ...d.ingest, dryRun: d.dryRun }));
  if (report.ingest && !d.dryRun) {
    const dead = (await pool.query<{ name: string; last_error: string | null; consecutive_zero_runs: number }>("select name, last_error, consecutive_zero_runs from sources where enabled and consecutive_zero_runs >= 3 order by name")).rows;
    if (dead.length) await alertOnce(pool, d.alert, "dead-sources", `${dead.length} source(s) failing for 3+ runs`, dead.map((s) => `${s.name} (${s.consecutive_zero_runs} runs): ${s.last_error ?? "zero results"}`).join("\n"));
  }

  if (report.ingest) console.log(`ingest: ${JSON.stringify(ingestTotals(report.ingest))}`);
  if (report.ingest && !d.dryRun) await stage("source-health", report, pool, d.alert, () => sourceHealth(pool, report, d.alert, report.ingest!));

  // alert only on an unusual burst of new postings (> 2x the 7-day daily average), not on backlog size
  if (report.ingest && !d.dryRun) {
    const today = report.ingest.reduce((a, x) => a + (x.inserted ?? 0), 0);
    const avg = await sevenDayAvgInserted(pool);
    if (avg !== null && today > Math.max(2 * avg, MIN_BURST)) await d.alert(`new-postings burst: ${today} in one run`, `7-day daily average is ${Math.round(avg)}; this run inserted ${today}.`);
  }

  // pick up a batch left unfinished by an earlier run before submitting new work
  report.extract = await stage("extract", report, pool, d.alert, async () => {
    if (d.dryRun) return runExtractBatch(pool, { ...d.extract, dryRun: true });     // what is pending and what it would cost
    const open = (await pool.query<{ ids: string[] }>("select stats->'batch_ids' ids from runs where stage='extract' and finished_at is null and stats->>'status'='submitted' order by id")).rows;
    for (const r of open) await runExtractBatch(pool, { ...d.extract, resumeBatchIds: r.ids });
    await pool.query("update runs set finished_at=now(), stats = stats || '{\"status\":\"resumed\"}' where stage='extract' and finished_at is null and stats->>'status'='submitted'");
    const rem = await remaining();
    if (rem <= 0) { await noteCap("Extraction skipped: the daily cap was already spent."); return undefined; }
    if (d.extract.extractor) {
      const pending = (await selectPending(pool, { ...d.extract, withText: false })).rows.length;      // a count: no description text
      if (pending <= (d.syncMaxExtract ?? 300)) { const st = await runExtract(pool, { ...d.extract, maxCostUsd: Math.min(3, rem) }); if (st.skippedForBudget && rem < 3) await noteCap(`Extraction stopped at the cap with ${st.skippedForBudget} postings left (they stay pending).`); return st; }
    }
    // up to the safety limit per run; the remainder stays pending and is picked up by the next run (logged, not a failure)
    const st = await runExtractBatch(pool, { ...d.extract, carryOverAbove: LARGE_RUN_ROWS, maxCostUsd: Number.isFinite(rem) ? rem : undefined });
    if (st.skippedForBudget) await noteCap(`Extraction trimmed to the cap: ${st.skippedForBudget} postings stay pending.`);
    return st;
  });
  { // extract failures: any API-level failure, or more than 10% of calls failing, marks the run not-ok
    const ex = report.extract;
    const apiFail = ex?.failures.filter((f) => !/^(refusal|max_tokens|schema:|no parsed output)/.test(f.reason)) ?? [];
    if (ex && ex.attempted > 0 && (apiFail.length > 0 || ex.failed / ex.attempted > 0.1))
      report.failures.push({ stage: "extract-calls", error: `${ex.failed} of ${ex.attempted} extract calls failed${apiFail[0] ? `; first API failure: ${apiFail[0].reason}` : ""}` });
  }
  if (report.extract?.carriedOver) console.log(`extract: ${report.extract.carriedOver} postings carried over to the next run`);

  for (const [i, u] of users.entries()) {
    const r = await stage(`match:${u.email}`, report, pool, d.alert, async () => {
      // each user gets an equal share of what is left, so one user's backlog (e.g. after editing their profile) can't use another's;
      // what a user doesn't spend rolls over to the users after them
      const rem = (await remaining()) / (users.length - i);
      const res = await dryRunUser(pool, u.email, { estimateOnly: d.dryRun, maxCostUsd: Number.isFinite(rem) ? rem : undefined, verifier: d.verifier ?? (async () => { throw new Error("sync verifier unused in daily"); }), syncBelow: d.verifier ? (d.syncMaxVerify ?? 120) : 0, outRoot: "/dev/null", label: u.email, batchVerifier: d.batchVerifier, embedder: d.embedder, live: !d.dryRun, contactName: d.contactName });
      const rep = res.report as { funnel?: { verified_now?: number; stored?: number; verify_failed?: number; verify_api_errors?: number; verify_skipped_budget?: number; verify_wanted?: number }; verify_error_sample?: string | null };
      const f = rep.funnel ?? {};
      if (f.verify_skipped_budget) await noteCap(`Verification for ${u.email} stopped at their share of the cap: ${f.verify_skipped_budget} postings left unchecked.`);
      const attempts = (f.verify_wanted ?? 0) - (f.verify_skipped_budget ?? 0);
      if ((f.verify_api_errors ?? 0) > 0 || (attempts > 0 && (f.verify_failed ?? 0) / attempts > 0.1))
        report.failures.push({ stage: `verify:${u.email}`, error: `${f.verify_failed} of ${attempts} verify calls failed${rep.verify_error_sample ? `; first error: ${rep.verify_error_sample}` : ""}` });
      return rep;
    });
    report.match.push(r ? { email: u.email, ok: true, verifiedNow: r.funnel?.verified_now, stored: r.funnel?.stored } : { email: u.email, ok: false, error: "see failures" });
  }
  // drop descriptions nobody can be shown (stays out of the DB size budget); extract + URL are kept, text is re-fetched on demand
  // housekeeping, not delivery: skipped when the egress cycle is already past the hard stop
  if (!d.dryRun && (await nonEssentialAllowed(pool)).ok) await stage("prune", report, pool, d.alert, async () => { const r = await pruneDescriptions(pool, { prefilter: d.extract.prefilter }); console.log(`prune: ${r.pruned} descriptions dropped (${(r.bytesFreed / 1048576).toFixed(1)}MB)`); });

  const soft = report.failures.filter((f) => f.stage === "extract-calls" || f.stage.startsWith("verify:"));
  if (soft.length) await alertOnce(pool, d.alert, "soft-failure", "daily run: model calls failing", soft.map((f) => `${f.stage}: ${f.error}`).join("\n") + "\nThe digest still goes out from what is already verified, with a note that new jobs weren't checked.");
  if (!d.dryRun) await pool.query("insert into runs (stage, stats, finished_at) values ('daily', $1, now())", [{ ok: report.failures.length === 0, capHit, spentToday: Number((await spentToday(pool)).toFixed(4)), failures: report.failures.map((f) => f.stage), inserted: report.ingest?.reduce((a, x) => a + (x.inserted ?? 0), 0) ?? 0, carriedOver: report.extract?.carriedOver ?? 0, egress: egressReport() }]);
  return report;
}

export const DEFAULT_USD_PER_USER = 0.5;
export const STALE_HOURS = 48;
export const MAX_FAILED_SOURCE_SHARE = 0.1;

/**
 * Source health after ingest:
 *  - any enabled source not refreshed (no successful ingest) for 48h+ -> ONE alert email per ET day listing them;
 *  - the run is not-ok only when more than 10% of sources failed; fewer get ONE alert email per ET day (naming any with jobs
 *    a user can still be shown) and the run stays ok. Sources already stale (covered by the stale alert) don't count.
 */
export async function sourceHealth(pool: pg.Pool, report: DailyReport, alert: Alerter, stats: IngestStats[]): Promise<{ stale: string[]; failed: string[]; failedWithMatches: string[] }> {
  const stale = (await pool.query<{ name: string; last_ok_at: Date | null; last_error: string | null }>(
    `select name, last_ok_at, last_error from sources where enabled and coalesce(last_ok_at, created_at) < now() - interval '${STALE_HOURS} hours' order by last_ok_at nulls first, name`)).rows;
  if (stale.length) {
    const fmt = (t: Date | null) => (t ? `${Math.round((Date.now() - new Date(t).getTime()) / 3_600_000)}h ago` : "never");
    await alertOnce(pool, alert, "stale-sources", `${stale.length} source(s) not refreshed in ${STALE_HOURS}h+`,
      stale.map((x) => `${x.name}: last OK ${fmt(x.last_ok_at)}${x.last_error ? ` (${x.last_error.slice(0, 120)})` : ""}`).join("\n"));
  }
  const failed = stats.filter((x) => !x.ok).map((x) => x.source);
  const known = new Set(stale.map((x) => x.name));
  const fresh = failed.filter((n) => !known.has(n));               // newly failing: these decide the run's health
  const failedWithMatches = fresh.length ? (await pool.query<{ name: string }>(
    `select distinct s.name from sources s join postings p on p.source_id = s.id join matches m on m.posting_id = p.id join users u on u.id = m.user_id
      where s.name = any($1) and u.status = 'active' and p.closed_at is null and m.status in ('new','interested') and m.dismissed_at is null order by 1`, [fresh])).rows.map((r) => r.name) : [];
  const share = stats.length ? fresh.length / stats.length : 0;
  const summary = `${fresh.length} of ${stats.length} sources failed (${(share * 100).toFixed(1)}%)${failedWithMatches.length ? `; with active matches: ${failedWithMatches.join(", ")}` : ""}`;
  if (share > MAX_FAILED_SOURCE_SHARE) report.failures.push({ stage: "ingest-sources", error: summary });
  else if (fresh.length) await alertOnce(pool, alert, "source-failures", `${fresh.length} source(s) failed; the run continued`,
    [summary, ...stats.filter((x) => fresh.includes(x.source)).map((x) => `${x.source}: ${(x.error ?? "failed").slice(0, 200)}`)].join("\n"));
  return { stale: stale.map((x) => x.name), failed, failedWithMatches };
}

const MIN_BURST = 100;
/** Average new postings per daily run over the previous 7 days (null when there is no history). */
export async function sevenDayAvgInserted(pool: pg.Pool): Promise<number | null> {
  const r = await pool.query<{ avg: string | null }>("select avg((stats->>'inserted')::int) avg from runs where stage='daily' and started_at > now() - interval '7 days'");
  return r.rows[0]?.avg == null ? null : Number(r.rows[0].avg);
}

/**
 * True when a daily run completed recently (ok or not): the backup cron then skips. It only covers a primary run that never finished.
 * 23h, not "today (UTC)": GitHub can start the backup after midnight, and the next day's backup is always 25h+ after that day's primary.
 */
export async function dailyAlreadyCompleted(pool: pg.Pool): Promise<boolean> {
  const r = await pool.query("select 1 from runs where stage='daily' and started_at > now() - interval '23 hours' limit 1");
  return (r.rowCount ?? 0) > 0;
}
