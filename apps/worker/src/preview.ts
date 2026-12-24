import { parseCriteria } from "./metros.js";
import type pg from "pg";
import { CriteriaConfig, isStale, postedInfo } from "@job-radar/core";
import { withTx } from "./db.js";
import { deliverUser, type TraceRow } from "./deliver.js";
import { fileMailer } from "./mailer.js";
import { dryRunUser, type BatchVerifier, type Verifier } from "./pipeline.js";
import type { Embedder } from "./embed.js";

/**
 * Dry run = the real pipeline for one user (verify + store matches, then the real digest selection / ranking / rendering) inside a
 * transaction that is rolled back. The only differences from a live run: nothing is committed, the mail goes to a file, no Sheet write,
 * and a paused user / the delivery clock don't block it.
 */
export async function previewUser(pool: pg.Pool, email: string, opts: { /** simulate this many consecutive daily digests from today's matches (no new postings arrive between days) */ days?: number; verifier: Verifier; batchVerifier?: BatchVerifier; embedder?: Embedder | null; outDir: string; label: string; maxCostUsd?: number; capOverride?: number; concurrency?: number; contactName?: string; thresholds?: number[]; enableCategories?: string[]; now?: Date; /** activation preview: the staged resume/profile, applied inside the rolled-back transaction only */ profileOverride?: { resumeText: string; parsedProfile: unknown } }) {
  return withTx(pool, async (c) => {
    const tx = c as unknown as pg.Pool;
    if (opts.profileOverride) await c.query("update profiles set resume_text=$2, parsed_profile=$3 from users u where u.id=profiles.user_id and u.email=$1", [email, opts.profileOverride.resumeText, JSON.stringify(opts.profileOverride.parsedProfile)]);
    const match = await dryRunUser(tx, email, { cachePool: pool, stagedProfile: !!opts.profileOverride, verifier: opts.verifier, batchVerifier: opts.batchVerifier, embedder: opts.embedder, outRoot: "/dev/null", label: opts.label, live: true, maxCostUsd: opts.maxCostUsd, capOverride: opts.capOverride, concurrency: opts.concurrency, thresholds: opts.thresholds, enableCategories: opts.enableCategories, contactName: opts.contactName });
    const uid = (await c.query<{ id: string }>("select id from users where email=$1", [email])).rows[0]!.id;
    await c.query("delete from digests where user_id=$1", [uid]);        // rolled back: lets a preview run even when today's real digest already went out
    const sent: { subject: string; text: string }[] = [];
    let trace: TraceRow[] = [];
    const file = fileMailer(opts.outDir);
    const dayRuns: { day: number; digest: { subject: string; text: string } | null; trace: TraceRow[]; outcome: string }[] = [];
    let delivery: Awaited<ReturnType<typeof deliverUser>> | undefined;
    for (let d = 0; d < (opts.days ?? 1); d++) {
      if (d > 0) await c.query("delete from digests where user_id=$1", [uid]);
      const before = sent.length;
      const r = await deliverUser(tx, uid, {
        mailer: { async send(m) { sent.push({ subject: m.subject, text: m.text }); return file.send(m); } },
        alert: async () => {}, now: new Date((opts.now ?? new Date()).getTime() + d * 864e5), from: "Job Radar <preview@example.invalid>", unsubBase: null, sheet: null, contactName: opts.contactName, preview: true, onTrace: (t) => { trace = t; },
      });
      if (d === 0) delivery = r;
      dayRuns.push({ day: d + 1, digest: sent.length > before ? sent[sent.length - 1]! : null, trace, outcome: r.outcome });
    }
    const supply = (await c.query<{ category: string; verified: number; passing: number; delivered: number }>(
      `select verify_result->>'category' category, count(*)::int verified, count(*) filter (where filter_pass)::int passing, count(*) filter (where delivered_at is not null)::int delivered
         from matches where user_id=$1 and verify_result is not null group by 1 order by 2 desc`, [uid])).rows;
    // items in this digest that the stale rule (older than rank.stale_after_days, no future deadline) applies to
    const cfg = parseCriteria((await c.query("select config from criteria where user_id=$1", [uid])).rows[0].config);
    const shown = (await c.query<{ company: string; title: string; posted: string | null; last_seen: Date; deadline: string | null; tier_note: string | null }>(
      `select p.company, p.title, p.posted, p.last_seen, e.facts->>'deadline' deadline, null tier_note from matches m join postings p on p.id=m.posting_id join posting_extracts e on e.posting_id=m.posting_id where m.user_id=$1 and m.last_shown_at >= now() - interval '5 minutes'`, [uid])).rows;
    const now = opts.now ?? new Date();
    const stale = shown.filter((r) => isStale(postedInfo(r.posted, r.last_seen).ageDays, r.deadline, now, cfg.rank.stale_after_days)).map((r) => `${r.company} — ${r.title} (${r.posted})`);
    return { match: match.report, delivery, supply, stale: { rule_days: cfg.rank.stale_after_days, tiered: !!cfg.rank.tiering, items_in_digest: shown.length, stale_items: stale }, digest: sent[0] ?? null, trace: dayRuns[0]?.trace ?? [], dayRuns };
  }, { rollback: true });
}
