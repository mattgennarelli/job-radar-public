import { recordSpend } from "./ledger.js";
import type pg from "pg";
import { adjustSeniority, buildExtractionInput, candidateYoe, categoryTitleOk, roleTextOf, checkVerify, CriteriaConfig, enabledCategories, levelFitFromFacts, ParsedProfile, parseFacts, rankScore, verifySystem, verifyUser, VerifyOutput, type CheckedVerify } from "@job-radar/core";
import { slimFacts } from "./db.js";
import { categoryOnlySystem, categoryOnlyUser, costUsd, verifySignature, VERIFY_MODEL } from "@job-radar/core";
import type { CategoryCaller, Verifier } from "./pipeline.js";
import type { Extractor } from "./extract.js";

interface Ctx { id: string; resume: string; crit: CriteriaConfig; cats: ReturnType<typeof enabledCategories>; yoe: number | null; notes: string[] }
async function ctxFor(pool: pg.Pool, email: string): Promise<Ctx> {
  const u = (await pool.query<{ id: string; resume_text: string; parsed_profile: unknown; config: unknown }>("select u.id, p.resume_text, p.parsed_profile, c.config from users u join profiles p on p.user_id=u.id join criteria c on c.user_id=u.id where u.email=$1", [email])).rows[0];
  if (!u) throw new Error(`no user ${email}`);
  const crit = CriteriaConfig.parse(u.config); const pp = ParsedProfile.parse(u.parsed_profile);
  const notes = pp.yoe_credits.map((c) => `${c.reason} counts as ${c.years} year${c.years === 1 ? "" : "s"} of experience`);
  if (crit.hard.levels_requested?.length) notes.push(`The candidate is applying at these levels: ${crit.hard.levels_requested.join(", ")}. Postings at those levels are level_fit "match"; "stretch" is one step above them, "over" is two or more.`);
  return { id: u.id, resume: u.resume_text, crit, cats: enabledCategories(crit), yoe: candidateYoe(u.resume_text, pp), notes };
}

interface Row { id: string; title: string; company: string; location: string | null; posted: string | null; last_seen: Date; facts: never; vr: CheckedVerify; description?: string | null }
const SELECT = `select m.posting_id id, p.title, p.company, p.location, p.posted, p.last_seen, ${slimFacts("e")} facts, m.verify_result vr`;
const FROM = `from matches m join postings p on p.id=m.posting_id join posting_extracts e on e.posting_id=p.id`;

const score = (c: Ctx, r: Row, v: CheckedVerify) =>
  v.category !== "other" && categoryTitleOk(c.cats.find((x) => x.name === v.category), r.title, r.company, roleTextOf(v))
    ? rankScore(c.crit, { fit: v.fit, category_fit: v.category_fit, level_fit: v.level_fit, company: r.company, category: v.category, facts: r.facts, reqs: v.requirements, posted: r.posted, anchor: r.last_seen, now: new Date(), title: r.title, candidateYoe: c.yoe, location: r.location }).score : null;

/** Stored matches that never got category_fit / level_fit: one short category call each (statuses kept, level from code, "match" without facts); no stored statuses -> full verify. */
export async function backfillStoredMatches(pool: pg.Pool, email: string, o: { caller: CategoryCaller; verifier: Verifier; dryRun?: boolean }) {
  const c = await ctxFor(pool, email);
  const rows = (await pool.query<Row>(`${SELECT} ${FROM} where m.user_id=$1 and m.status='new' and m.dismissed_at is null and p.closed_at is null and m.verify_result is not null and m.verify_result->>'category' <> 'other' and not (m.verify_result ? 'category_fit') and m.filter_pass`, [c.id])).rows;
  const withReqs = rows.filter((r) => r.vr.requirements?.length), without = rows.filter((r) => !r.vr.requirements?.length);
  const out = { catOnly: withReqs.length, full: without.length, done: 0, failed: 0, usage: { input: 0, output: 0 }, fullUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  if (o.dryRun) return out;
  const system = categoryOnlySystem(c.cats);
  let k = 0;
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (k < withReqs.length) {
      const r = withReqs[k++]!;
      try {
        const res = await o.caller(system, categoryOnlyUser({ company: r.company, title: r.title, category: r.vr.category, role_summary: r.vr.role_summary ?? "" }));
        out.usage.input += res.usage.input; out.usage.output += res.usage.output;
        const cf = res.text.trim().toLowerCase().match(/\b(core|adjacent|none)\b/)?.[1]; if (!cf) { out.failed++; continue; }
        const v = { ...r.vr, category_fit: cf, level_fit: levelFitFromFacts(c.crit.hard, r.facts, r.title, c.yoe) ?? "match" } as CheckedVerify;
        await pool.query("update matches set verify_result = verify_result || $3::jsonb, score = $4 where user_id=$1 and posting_id=$2", [c.id, r.id, JSON.stringify({ category_fit: v.category_fit, level_fit: v.level_fit }), score(c, r, v)]);
        out.done++;
      } catch { out.failed++; }
    }
  }));
  const f = await fullVerify(pool, c, without.map((r) => r.id), o.verifier);
  out.done += f.done; out.failed += f.failed; out.fullUsage = f.usage;
  return out;
}

/** Full re-verify of specific stored matches (description + extracted requirements read fresh); result replaces verify_result, score recomputed. */
async function fullVerify(pool: pg.Pool, c: Ctx, ids: string[], verifier: Verifier) {
  const out = { done: 0, failed: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  if (!ids.length) return out;
  const rows = (await pool.query<Row & { req: unknown }>(`${SELECT}, p.description, e.facts->'requirements' req ${FROM} where m.user_id=$1 and m.posting_id = any($2)`, [c.id, ids])).rows;
  const system = verifySystem(c.resume, c.cats, c.notes);
  for (const r of rows) {
    (r.facts as { requirements: unknown }).requirements = r.req ?? [];
    try {
      const res = await verifier(system, verifyUser({ company: r.company, title: r.title, location: r.location, description: r.description ?? null }, r.facts));
      for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) out.usage[k] += res.usage[k];
      const parsed = VerifyOutput.safeParse(res.out);
      if (!parsed.success || res.stopReason === "refusal" || res.stopReason === "max_tokens") { out.failed++; continue; }
      const v = checkVerify(parsed.data, r.facts, c.resume, c.cats);
      v.level_fit = levelFitFromFacts(c.crit.hard, r.facts, r.title, c.yoe) ?? v.level_fit;
      await pool.query("update matches set verify_result = $3::jsonb, score = $4 where user_id=$1 and posting_id=$2", [c.id, r.id, JSON.stringify({ ...v, multipliers: null, flags: [], via: "tags" }), score(c, r, v)]);
      out.done++;
    } catch { out.failed++; }
  }
  return out;
}

/** Re-extract specific postings (description already stored), replace their facts, drop cached verifications, re-verify every user's stored match for them. */
export async function reextractAndReverify(pool: pg.Pool, ids: string[], o: { extractor: Extractor; verifier: Verifier; emails: string[]; dryRun?: boolean }) {
  const posts = (await pool.query<{ id: string; company: string; title: string; location: string | null; posted: string | null; description: string | null; feed_meta: Record<string, string | number | boolean | null> }>("select id, company, title, location, posted, description, feed_meta from postings where id = any($1)", [ids])).rows;
  const out = { extracted: 0, failed: 0, before: {} as Record<string, number>, after: {} as Record<string, number>, usage: { input: 0, output: 0, cacheRead: 0 }, verify: {} as Record<string, unknown> };
  if (o.dryRun) return out;
  for (const p of posts) {
    try {
      const old = (await pool.query<{ facts: { requirements?: unknown[] } }>("select facts from posting_extracts where posting_id=$1", [p.id])).rows[0]?.facts;
      const call = await o.extractor(buildExtractionInput({ ...p, feedMeta: p.feed_meta } as never));
      out.usage.input += call.usage.input; out.usage.output += call.usage.output; out.usage.cacheRead += call.usage.cacheRead;
      if (call.facts === undefined) { out.failed++; continue; }
      const parsed = parseFacts(call.facts); if (!parsed.ok) { out.failed++; continue; }
      parsed.facts.seniority = adjustSeniority(p.title, parsed.facts.seniority) as typeof parsed.facts.seniority;
      out.before[p.id] = old?.requirements?.length ?? 0; out.after[p.id] = parsed.facts.requirements?.length ?? 0;
      await pool.query("update posting_extracts set facts=$2, model=model where posting_id=$1", [p.id, parsed.facts]);
      await pool.query("delete from verify_cache where posting_id=$1", [p.id]);
      out.extracted++;
    } catch { out.failed++; }
  }
  for (const email of o.emails) {
    const c = await ctxFor(pool, email);
    const mine = (await pool.query<{ posting_id: string }>("select posting_id from matches where user_id=$1 and posting_id = any($2)", [c.id, ids])).rows.map((r) => r.posting_id);
    out.verify[email] = { postings: mine.length, ...(await fullVerify(pool, c, mine, o.verifier)) };
  }
  return out;
}

/** Open, un-actioned matches whose stored category is no longer one of the user's enabled categories: one short call each to map them to a current category (core | adjacent) or "none" (-> category 'other', score null, never delivered). Stored requirement statuses are kept. */
export async function recategorizeStale(pool: pg.Pool, email: string, o: { caller: CategoryCaller; dryRun?: boolean }) {
  const c = await ctxFor(pool, email);
  const names = new Set(c.cats.map((x) => x.name));
  const rows = (await pool.query<Row>(`${SELECT} ${FROM} where m.user_id=$1 and m.status in ('new','interested') and m.dismissed_at is null and p.closed_at is null and m.verify_result is not null and m.verify_result->>'category' <> 'other'`, [c.id])).rows.filter((r) => !names.has(r.vr.category));
  const out = { stale: rows.length, mapped: 0, dropped: 0, failed: 0, usage: { input: 0, output: 0 }, to: {} as Record<string, number> };
  if (o.dryRun) return out;
  const system = `Pick the single best-fitting job category for a posting. Categories:\n${c.cats.map((x, i) => `${i + 1}. ${x.name}${x.description ? ` — ${x.description}` : ""}`).join("\n")}\nAnswer with exactly "<number> core", "<number> adjacent", or "none" if no category fits. Nothing else.`;
  let k = 0;
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (k < rows.length) {
      const r = rows[k++]!;
      try {
        const res = await o.caller(system, `Company: ${r.company}\nTitle: ${r.title}\nSummary: ${r.vr.role_summary ?? ""}`);
        out.usage.input += res.usage.input; out.usage.output += res.usage.output;
        const t = res.text.trim().toLowerCase(); const m = t.match(/^(\d+)\s+(core|adjacent)\b/);
        if (m) {
          const cat = c.cats[Number(m[1]) - 1]; if (!cat) { out.failed++; continue; }
          const v = { ...r.vr, category: cat.name, category_fit: m[2] } as CheckedVerify;
          await pool.query("update matches set verify_result = verify_result || $3::jsonb, score = $4 where user_id=$1 and posting_id=$2", [c.id, r.id, JSON.stringify({ category: v.category, category_fit: v.category_fit }), score(c, r, v)]);
          out.mapped++; out.to[cat.name] = (out.to[cat.name] ?? 0) + 1;
        } else if (/^none\b/.test(t)) {
          await pool.query("update matches set verify_result = verify_result || '{\"category\":\"other\"}'::jsonb, score = null where user_id=$1 and posting_id=$2", [c.id, r.id]);
          out.dropped++;
        } else out.failed++;
      } catch { out.failed++; }
    }
  }));
  return out;
}

/**
 * After a category's wording changed: instead of verifying everything again, ask one short question per UNDELIVERED match ("how closely does this
 * fit its category?"). "none" -> category 'other' (never delivered). Every match verified under the old wording is carried to the new signature,
 * stored results unchanged (delivered ones are not looked at). Without `caller` nothing is called or written: the estimate only.
 */
export async function recheckCategories(pool: pg.Pool, email: string, o: { oldSig: string; oldVersion?: number; /** only this category's wording changed: check its matches, carry the rest */ category?: string; caller?: CategoryCaller }) {
  const c = await ctxFor(pool, email);
  const u = (await pool.query<{ pv: number }>("select p.version pv from profiles p where p.user_id=$1", [c.id])).rows[0]!;
  const newSig = verifySignature(u.pv, c.cats);
  const under = "m.user_id=$1 and (m.verify_sig=$2 or (m.verify_sig is null and m.criteria_version=$3))";
  const rows = (await pool.query<{ id: string; company: string; title: string; category: string; role_summary: string }>(
    `select m.posting_id id, p.company, p.title, m.verify_result->>'category' category, coalesce(m.verify_result->>'role_summary','') role_summary
       from matches m join postings p on p.id=m.posting_id
      where ${under} and m.delivered_at is null and m.status='new' and m.dismissed_at is null and p.closed_at is null and coalesce(m.verify_result->>'category','other') <> 'other'`, [c.id, o.oldSig, o.oldVersion ?? -1])).rows.filter((r) => !o.category || r.category === o.category);
  const system = categoryOnlySystem(c.cats);
  const tokens = rows.reduce((a, r) => a + Math.ceil((system.length + categoryOnlyUser(r).length) / 4), 0);
  const out = { to_check: rows.length, est_cost_usd: Number(costUsd(VERIFY_MODEL, { input: tokens, output: rows.length * 3 }).toFixed(4)), removed: [] as string[], kept: 0, failed: 0, carried: 0 };
  if (!o.caller) return out;
  const gone: string[] = [];
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, failed: 0 };
  for (const r of rows) {
    const res = await o.caller(system, categoryOnlyUser(r));
    usage.calls++; usage.input += res.usage.input; usage.output += res.usage.output; usage.cacheRead += res.usage.cacheRead; usage.cacheWrite += res.usage.cacheWrite;
    const w = res.text.trim().toLowerCase().match(/\b(core|adjacent|none)\b/)?.[1];
    if (!w) out.failed++;
    else if (w === "none") { gone.push(r.id); out.removed.push(`${r.company} — ${r.title} (${r.category})`); }
    else { out.kept++; await pool.query("update matches set verify_result = verify_result || jsonb_build_object('category_fit', $3::text) where user_id=$1 and posting_id=$2", [c.id, r.id, w]); }
  }
  await recordSpend(VERIFY_MODEL, usage, { purpose: "verify", batch: false });
  if (gone.length) await pool.query("update matches set verify_result = verify_result || '{\"category\":\"other\",\"category_fit\":\"none\"}'::jsonb, score = null where user_id=$1 and posting_id = any($2)", [c.id, gone]);
  // a failed answer stays on the old signature, so the next normal match verifies it again
  const done = rows.filter((r) => !gone.includes(r.id)).length - out.kept;
  const failedIds = done > 0 ? (await pool.query<{ id: string }>(`select m.posting_id id from matches m where ${under} and m.posting_id = any($4) and not (m.verify_result ? 'category_fit')`, [c.id, o.oldSig, o.oldVersion ?? -1, rows.map((r) => r.id)])).rows.map((r) => r.id) : [];
  out.carried = (await pool.query(`update matches m set verify_sig=$4 where ${under} and not (m.posting_id = any($5))`, [c.id, o.oldSig, o.oldVersion ?? -1, newSig, failedIds])).rowCount ?? 0;
  await pool.query("insert into verify_cache (user_id, posting_id, verify_sig, result) select user_id, posting_id, $3, result from verify_cache where user_id=$1 and verify_sig=$2 on conflict (user_id, posting_id, verify_sig) do nothing", [c.id, o.oldSig, newSig]);
  if (gone.length) await pool.query("update verify_cache set result = result || '{\"category\":\"other\",\"category_fit\":\"none\"}'::jsonb where user_id=$1 and verify_sig=$2 and posting_id = any($3)", [c.id, newSig, gone]);
  return out;
}
