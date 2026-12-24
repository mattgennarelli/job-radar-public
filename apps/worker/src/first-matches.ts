/**
 * A new user's first matches, right after onboarding: grade existing postings against their profile (hard spend cap,
 * outside the daily cap), then send their first digest, which is what makes the jobs appear in the web app.
 */
import type pg from "pg";
import { deliverUser, type DeliverDeps } from "./deliver.js";
import { withSpend } from "./ledger.js";
import { dryRunUser, type Verifier } from "./pipeline.js";

export const FIRST_MATCH_CAP_USD = 0.25;
/** calls in flight when the cap is reached finish anyway, so stop a little short of it */
const CONCURRENCY = 4, MARGIN_USD = 0.02;

export interface FirstMatchResult { email: string; ok: boolean; verified: number; costUsd: number; outcome?: string; error?: string }

export async function runFirstMatches(pool: pg.Pool, d: { verifier: Verifier; deliver: DeliverDeps; capUsd?: number }): Promise<FirstMatchResult[]> {
  const cap = d.capUsd ?? FIRST_MATCH_CAP_USD;
  const out: FirstMatchResult[] = [];
  for (;;) {
    // one at a time, claimed so two runners can't grade the same user; a claim older than 30 minutes is retried once
    const job = (await pool.query<{ id: string; user_id: string; email: string }>(
      `update jobs j set status='running', locked_at=now(), attempts=attempts+1 from users u
        where u.id=j.user_id and j.id = (select id from jobs where kind='first_matches' and (status='queued' or (status='running' and attempts<2 and locked_at < now() - interval '30 minutes')) order by id limit 1 for update skip locked)
        returning j.id, j.user_id, u.email`)).rows[0];
    if (!job) return out;
    try {
      const m = await withSpend({ purpose: "onboarding", oneTime: true, note: "first matches" }, () =>
        dryRunUser(pool, job.email, { verifier: d.verifier, live: true, outRoot: "/dev/null", label: "new-user", maxCostUsd: Math.max(0, cap - MARGIN_USD), concurrency: CONCURRENCY, embedder: null }));
      const rep = m.report as { funnel: { verified_now: number; verify_wanted: number; verify_api_errors: number }; tokens_and_cost: { cost_usd: number }; degraded: boolean; verify_error_sample: string | null };
      if (rep.degraded) throw new Error(`no posting could be graded: ${rep.verify_error_sample ?? "unknown error"}`);
      const sent = await deliverUser(pool, job.user_id, { ...d.deliver, ignoreClock: true, ignoreQuiet: true });
      await pool.query("update jobs set status='done', last_error=null where id=$1", [job.id]);
      out.push({ email: job.email, ok: true, verified: rep.funnel.verified_now, costUsd: rep.tokens_and_cost.cost_usd, outcome: sent.outcome });
    } catch (e) {
      const msg = (e as Error).message.slice(0, 500);
      await pool.query("update jobs set status='failed', last_error=$2 where id=$1", [job.id, msg]);
      await d.deliver.alert(`first matches failed for ${job.email}`, msg);
      out.push({ email: job.email, ok: false, verified: 0, costUsd: 0, error: msg });
    }
  }
}
