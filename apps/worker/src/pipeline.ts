import { parseCriteria } from "./metros.js";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import {
  categoryTitleOk, categoryAdmits, roleTextOf, effectiveTags, applyHardFilters, AGENCY_TEXT_SQL, AI_WORK_SQL, AI_GIG_SQL, candidateYoe, rankScore, assertUrlsFromPostings, fnv1a, verifySignature, categoryEmbedText, cosine, enabledCategories, firstSentence, groupSimilar, officeText, payShort, pickRepresentative, preferredGeos, postingEmbedText, summarizeRequirements, collapseTitle, checkVerify, costUsd, CriteriaConfig, finalScore, multipliers, ParsedProfile,
  pickDaily, renderDigest, VERIFY_MODEL, verifySystem, verifyUser, categoryOnlySystem, categoryOnlyUser, levelFitFromFacts, VerifyOutput, type CheckedVerify, type CutReason, type DigestItem, type PostingFacts,
} from "@job-radar/core";
import { mkdirSync, writeFileSync } from "node:fs";
import { runBatches, textOf, type BatchApi } from "./batch.js";
import { EMBED_MODEL, type Embedder } from "./embed.js";
import type pg from "pg";
import { slimFacts } from "./db.js";
import { hydrateRows } from "./hydrate.js";
import { hardSql } from "./hard-sql.js";
import { recordSpend } from "./ledger.js";

export interface VerifyCall { out?: unknown; usage: { input: number; output: number; cacheRead: number; cacheWrite: number }; stopReason?: string | null }
/** One verify call. system = stable per-user prefix (cacheable); user = the posting. */
export type Verifier = (system: string, user: string) => Promise<VerifyCall>;

export type CategoryCaller = (system: string, user: string) => Promise<{ text: string; usage: { input: number; output: number; cacheRead: number; cacheWrite: number } }>;
export function anthropicCategoryCaller(client = new Anthropic(), model = VERIFY_MODEL): CategoryCaller {
  return async (system, user) => {
    const r = await client.messages.create({ model, max_tokens: 16, thinking: { type: "disabled" }, system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: user }] });
    const t = r.content.find((b): b is Anthropic.TextBlock => b.type === "text");
    return { text: t?.text ?? "", usage: { input: r.usage.input_tokens, output: r.usage.output_tokens, cacheRead: r.usage.cache_read_input_tokens ?? 0, cacheWrite: r.usage.cache_creation_input_tokens ?? 0 } };
  };
}

export function anthropicVerifier(client = new Anthropic(), model = VERIFY_MODEL): Verifier {
  return async (system, user) => {
    const r = await client.messages.create({
      model, max_tokens: 4096, thinking: { type: "disabled" },
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],   // profile + rules: same bytes for every posting of this user
      output_config: { effort: "low", format: zodOutputFormat(VerifyOutput) },
      messages: [{ role: "user", content: user }],
    });
    const t = r.content.find((b): b is Anthropic.TextBlock => b.type === "text");
    let out: unknown;
    try { out = t ? JSON.parse(t.text) : undefined; } catch { /* undefined */ }
    return { out, stopReason: r.stop_reason,
      usage: { input: r.usage.input_tokens, output: r.usage.output_tokens, cacheRead: r.usage.cache_read_input_tokens ?? 0, cacheWrite: r.usage.cache_creation_input_tokens ?? 0 } };
  };
}

/** Daily path: all of a user's verify calls as one Message Batch (50% price). Returns results in input order. */
export type BatchVerifier = (system: string, users: string[]) => Promise<VerifyCall[]>;

export function anthropicBatchVerifier(api: BatchApi, model = VERIFY_MODEL, opts: { pollMs?: number; sleep?: (ms: number) => Promise<void> } = {}): BatchVerifier {
  return async (system, users) => {
    const requests = users.map((u, i) => ({
      custom_id: `v${i}`,
      params: {
        model, max_tokens: 4096, thinking: { type: "disabled" as const },
        system: [{ type: "text" as const, text: system, cache_control: { type: "ephemeral" as const } }],
        output_config: { effort: "low" as const, format: zodOutputFormat(VerifyOutput) },
        messages: [{ role: "user" as const, content: u }],
      },
    }));
    const { results } = await runBatches(api, requests, { pollMs: opts.pollMs, sleep: opts.sleep });
    return users.map((_, i): VerifyCall => {
      const r = results.get(`v${i}`);
      if (!r || r.type !== "succeeded" || !r.message) return { out: undefined, stopReason: r?.type ?? "missing", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      let out: unknown;
      try { const t = textOf(r.message.content); out = t ? JSON.parse(t) : undefined; } catch { /* undefined */ }
      return { out, stopReason: r.message.stop_reason, usage: { input: r.message.usage.input_tokens, output: r.message.usage.output_tokens, cacheRead: r.message.usage.cache_read_input_tokens ?? 0, cacheWrite: r.message.usage.cache_creation_input_tokens ?? 0 } };
    });
  };
}

interface Cand { id: string; url: string; company: string; title: string; location: string | null; agency_text: boolean; ai_gig: boolean; description: string | null; first_seen: Date; last_seen: Date; posted: string | null; via_aggregator: boolean; facts: PostingFacts }

const CUT_LABEL = (c: CriteriaConfig): Record<CutReason | "no_category_match", string> => ({
  location: c.hard.location_mode === "local_only" ? `outside ${c.hard.locations.map((l) => l.city ?? l.state).join("/")} (or remote not tied there)` : "location not allowed",
  location_excluded: "in locations you excluded",
  workplace: "workplace type not allowed",
  employment_type: "not the employment type you want",
  seniority: `excluded level (${c.hard.seniority_excluded.join(", ")})`,
  pay_below_floor: `paid under $${((c.hard.pay_floor ?? 0) / 1000).toFixed(0)}k`,
  yoe_too_high: `required more than ${c.hard.max_yoe_required} years`,
  yoe_gap: "asked for much more experience than you have",
  title_excluded: "excluded title", company_blocked: "blocked company",
  deadline_passed: "application deadline already passed", ai_training_gig: "AI-training gig work", language_in_title: "title asks for a language not on your resume", temp_or_agency: "temporary, seasonal or agency-staffed role",
  no_category_match: "not in any of your target fields",
});

export interface DryRunResult { outDir: string; report: Record<string, unknown> }

/** Bulk loads leave description and facts.requirements out (the bytes dominate egress); fetch them for the few postings that need them. */
async function loadFull(pool: pg.Pool, cs: Cand[]): Promise<void> {
  if (!cs.length) return;
  const by = new Map(cs.map((c) => [c.id, c]));
  for (const r of (await pool.query<{ id: string; description: string | null; req: unknown }>("select p.id, p.description, e.facts->'requirements' req from postings p join posting_extracts e on e.posting_id=p.id where p.id = any($1)", [[...by.keys()]])).rows) {
    const c = by.get(r.id)!; c.description = r.description; c.facts.requirements = (r.req ?? []) as Cand["facts"]["requirements"];
  }
}

export async function dryRunUser(pool: pg.Pool, email: string, opts: { /** pool OUTSIDE any dry-run transaction: verify results are cached through it so a rolled-back preview still leaves them for the next one */ cachePool?: pg.Pool; /** count stored results lacking the stage-1 fields (category_fit / level_fit) as not yet verified; used by the separately approved re-verify, never by the daily run */ reverifyMissingFields?: boolean; /** with reverifyMissingFields: survivors whose requirement statuses are already stored need only a category_fit call (level is computed in code); report the split, no model calls here */ categoryOnly?: boolean; /** with categoryOnly: actually make the category_fit calls and merge the result into the stored verification (otherwise estimate only) */ categoryCaller?: CategoryCaller; /** the resume text is staged (not the saved profile): cache entries are keyed by its hash */ stagedProfile?: boolean; verifier: Verifier; outRoot: string; label: string; concurrency?: number; maxCostUsd?: number; whatIf?: Partial<CriteriaConfig["hard"]>; /** categories to enable for this run only (what-if) */ enableCategories?: string[]; contactName?: string; batchVerifier?: BatchVerifier; embedder?: Embedder | null; /** report how many extra postings the embedding fallback would admit at each threshold */ thresholds?: number[]; /** persist verified matches (version-stamped) instead of rendering a digest; skips postings already verified for the current profile+criteria versions */ live?: boolean; /** one-off backlog verify: overrides criteria verify_cap */ capOverride?: number; /** stop once it is known what would be verified: no model call, nothing written or re-fetched (dry run) */ estimateOnly?: boolean; /** run verification synchronously when this few postings need it (a batch queue wait costs Actions minutes) */ syncBelow?: number }): Promise<DryRunResult> {
  const t0 = Date.now();
  const u = (await pool.query<{ id: string; resume_text: string; parsed_profile: unknown; config: unknown; version: number; pv: number; prior_sigs: string[] | null }>(
    `select u.id, p.resume_text, p.parsed_profile, c.config, c.version, p.version pv, c.prior_sigs from users u join profiles p on p.user_id=u.id join criteria c on c.user_id=u.id where u.email=$1`, [email])).rows[0];
  if (!u) throw new Error(`no user ${email}`);
  const stored = parseCriteria(u.config);
  const unknownCats = (opts.enableCategories ?? []).filter((n) => !stored.categories.some((c) => c.name === n));
  if (unknownCats.length) throw new Error(`no such category: ${unknownCats.join(", ")}`);
  const crit: CriteriaConfig = { ...stored, categories: stored.categories.map((c) => (opts.enableCategories?.includes(c.name) ? { ...c, enabled: true } : c)) };
  const cats = enabledCategories(crit);
  const parsedProfile = ParsedProfile.parse(u.parsed_profile);
  const candYoe = candidateYoe(u.resume_text, parsedProfile);
  const candidateNotes = parsedProfile.yoe_credits.map((c) => `${c.reason} counts as ${c.years} year${c.years === 1 ? "" : "s"} of experience`);
  if (crit.hard.levels_requested?.length) candidateNotes.push(`The candidate is applying at these levels: ${crit.hard.levels_requested.join(", ")}. Postings at those levels are level_fit "match"; "stretch" is one step above them, "over" is two or more.`);

  const log = (m: string) => console.error(`[dry-run ${opts.label} +${Math.round((Date.now() - t0) / 1000)}s] ${m}`);
  log("loading postings");
  // only candidate rows leave the database: the hard filters that can be decided in SQL run there (a superset of what the JS filters keep; the JS filters still run on what comes back)
  const sqlOn = process.env.HARD_FILTER_SQL !== "0";
  const hs = hardSql(crit, { candidateYoe: candYoe, cats, tagFilter: crit.match.embedding_threshold == null && !opts.thresholds?.length, skip: process.env.HSQL_SKIP?.split(",") });
  const CAND_COLS = `p.id, p.url, p.company, p.title, p.location, coalesce(p.description ~* '${AGENCY_TEXT_SQL.replace(/'/g, "''")}', false) agency_text, coalesce(p.description ~* '${AI_WORK_SQL.replace(/'/g, "''")}' and p.description ~* '${AI_GIG_SQL}', false) ai_gig, null::text description, p.first_seen, p.last_seen, p.posted, p.via_aggregator, ${slimFacts("e")} facts`;
  const cands = (await pool.query<Cand>(
    `select * from (select ${CAND_COLS}
       from postings p join posting_extracts e on e.posting_id = p.id where p.closed_at is null${sqlOn ? `\n and ${hs.inner}` : ""}) b${sqlOn && hs.outer ? `\n where ${hs.outer}` : ""}`, sqlOn ? hs.params : [])).rows;
  const openTotal = Number((await pool.query<{ n: string }>("select count(*) n from postings p join posting_extracts e on e.posting_id = p.id where p.closed_at is null")).rows[0]!.n);

  for (const c of cands) c.facts.function_tags = effectiveTags(c.title, c.facts.function_tags);   // title keywords force the tag
  log(`loaded ${cands.length}`);
  // ---- stage 3: hard filters + category tag overlap (code only) ----
  const cuts: Record<string, number> = {};
  const bump = (k: string) => (cuts[k] = (cuts[k] ?? 0) + 1);
  const tagRank = new Map<string, number>();                      // earlier tag in a category = stronger signal
  for (const cat of cats) cat.function_tags.forEach((t, i) => tagRank.set(t, Math.min(tagRank.get(t) ?? 99, i)));
  const survivors: { c: Cand; flags: string[]; tagScore: number; catNames: Set<string>; via?: "embedding"; sim?: number }[] = [];
  const noTag: { c: Cand; flags: string[] }[] = [];
  const afterHard: Cand[] = [];
  for (const c of cands) {
    const r = applyHardFilters(crit.hard, { title: c.title, company: c.company, facts: c.facts, agencyText: c.agency_text, aiGig: c.ai_gig }, { candidateYoe: candYoe, resumeText: u.resume_text });
    if (!r.pass) { bump(r.reason); continue; }
    afterHard.push(c);
    const admitting = cats.filter((cat) => categoryAdmits(cat, c.facts.function_tags, c.title));
    if (!admitting.length) { noTag.push({ c, flags: r.flags }); continue; }
    const hits = c.facts.function_tags.filter((t) => admitting.some((cat) => cat.function_tags.includes(t)));
    // a title-only category has no tag to rank by: count the title match as the strongest signal
    survivors.push({ c, flags: r.flags, tagScore: hits.length ? hits.reduce((a, t) => a + 1 / (1 + tagRank.get(t)!), 0) : 1, catNames: new Set(admitting.map((cat) => cat.name)) });
  }

  // ---- embedding fallback: no tag overlap -> admit if the posting is close to an enabled category description ----
  const threshold = crit.match.embedding_threshold;
  let embeddingReport: Record<string, unknown> | null = null;
  if (noTag.length && (threshold != null || opts.thresholds?.length)) {
    if (!opts.embedder) embeddingReport = { skipped: "no embedder configured (set VOYAGE_API_KEY)", candidates: noTag.length };
    else {
      const catVecs = await opts.embedder(cats.map(categoryEmbedText));
      const have = new Map<string, number[]>();
      for (let i = 0; i < noTag.length; i += 2000) {
        const ids = noTag.slice(i, i + 2000).map((x) => x.c.id);
        for (const r of (await pool.query<{ posting_id: string; e: string }>("select posting_id, embedding::text e from posting_extracts where posting_id = any($1) and embedding is not null", [ids])).rows) have.set(r.posting_id, JSON.parse(r.e));
      }
      const missing = noTag.filter((x) => !have.has(x.c.id));
      await loadFull(pool, missing.map((x) => x.c));
      log(`embedding ${missing.length} postings (${noTag.length - missing.length} cached)`);
      for (let i = 0; i < missing.length; i += 64) {
        const batch = missing.slice(i, i + 64);
        const vecs = await opts.embedder(batch.map((x) => postingEmbedText({ title: x.c.title, company: x.c.company, description: x.c.description, function_tags: x.c.facts.function_tags })));
        for (const [k, x] of batch.entries()) {
          have.set(x.c.id, vecs[k]!);
          await pool.query("update posting_extracts set embedding = $2::vector, embedding_model = $3 where posting_id = $1", [x.c.id, `[${vecs[k]!.join(",")}]`, EMBED_MODEL]);
        }
      }
      const sims = noTag.map((x) => { const v = have.get(x.c.id)!; const per = catVecs.map((cv) => cosine(v, cv)); const best = per.indexOf(Math.max(...per)); return { x, sim: per[best]!, cat: cats[best]!.name }; });
      const admittedAt: Record<string, number> = {};
      for (const t of opts.thresholds ?? []) admittedAt[String(t)] = sims.filter((s2) => s2.sim >= t).length;
      const admitted = threshold == null ? [] : sims.filter((s2) => s2.sim >= threshold);
      for (const a of admitted) survivors.push({ c: a.x.c, flags: [...a.x.flags, "via_embedding"], tagScore: 0.3 * a.sim, catNames: new Set([a.cat]), via: "embedding", sim: a.sim });
      noTag.splice(0, noTag.length, ...sims.filter((s2) => threshold == null || s2.sim < threshold).map((s2) => s2.x));
      embeddingReport = { threshold, candidates: sims.length, embedded_now: missing.length, admitted: admitted.length, extra_admitted_at: admittedAt, top_sims: sims.sort((a, b) => b.sim - a.sim).slice(0, 8).map((s2) => `${s2.sim.toFixed(3)} ${s2.x.c.company} — ${s2.x.c.title}`) };
    }
  }
  if (noTag.length) cuts["no_category_match"] = noTag.length;

  // what-if: extra cuts if candidate (unconfirmed) hard settings were applied to the survivors
  const whatIf: Record<string, number> = {};
  if (opts.whatIf) for (const [k, v] of Object.entries(opts.whatIf)) {
    const h = { ...crit.hard, [k]: v };
    whatIf[`${k}=${JSON.stringify(v)}`] = survivors.filter((s) => !applyHardFilters(h, { title: s.c.title, company: s.c.company, facts: s.c.facts, agencyText: s.c.agency_text, aiGig: s.c.ai_gig }, { candidateYoe: candYoe, resumeText: u.resume_text }).pass).length;
  }

  let alreadyVerified = 0;
  if (opts.live) {
    const sig = verifySignature(u.pv, cats);
    const have = new Set((await pool.query<{ posting_id: string }>("select posting_id from matches where user_id=$1 and profile_version=$2 and (verify_sig=$3 or (verify_sig is null and criteria_version=$4))" + (opts.reverifyMissingFields ? " and verify_result ? 'category_fit'" : ""), [u.id, u.pv, sig, u.version])).rows.map((r) => r.posting_id));
    for (let i = survivors.length - 1; i >= 0; i--) if (have.has(survivors[i]!.c.id)) { survivors.splice(i, 1); alreadyVerified++; }
  }

  // matches verified before the user's latest profile / category edit are shown as "being re-checked": verify those first,
  // whether or not they still carry a tag of an enabled category (the new result is what replaces them)
  const recheck = new Set<string>();
  if (opts.live && u.prior_sigs?.length) {
    const ids = (await pool.query<{ posting_id: string }>("select m.posting_id from matches m join postings p on p.id=m.posting_id where m.user_id=$1 and m.verify_sig = any($2) and m.verify_sig <> $3 and m.dismissed_at is null and p.closed_at is null",
      [u.id, u.prior_sigs, verifySignature(u.pv, cats)])).rows.map((r) => r.posting_id);
    for (const id of ids) recheck.add(id);
    const have = new Set(survivors.map((s) => s.c.id));
    const missing = ids.filter((id) => !have.has(id));
    if (missing.length) {
      const extra = (await pool.query<Cand>(`select ${CAND_COLS} from postings p join posting_extracts e on e.posting_id = p.id where p.id = any($1)`, [missing])).rows;
      for (const c of extra) {
        c.facts.function_tags = effectiveTags(c.title, c.facts.function_tags);
        const r = applyHardFilters(crit.hard, { title: c.title, company: c.company, facts: c.facts, agencyText: c.agency_text, aiGig: c.ai_gig }, { candidateYoe: candYoe, resumeText: u.resume_text });
        if (r.pass) survivors.push({ c, flags: r.flags, tagScore: 0, catNames: new Set() });      // a job the hard filters now cut is hidden anyway
      }
    }
  }

  let catOnly = { count: 0, tokensIn: 0, tokensOut: 0, none: 0 };
  if (opts.live && opts.reverifyMissingFields && opts.categoryOnly && survivors.length) {
    const sig = verifySignature(u.pv, cats);
    const rows = (await pool.query<{ posting_id: string; category: string; summary: string }>("select posting_id, verify_result->>'category' category, left(coalesce(verify_result->>'role_summary',''),400) summary from matches where user_id=$1 and profile_version=$2 and (verify_sig=$3 or (verify_sig is null and criteria_version=$4)) and not (verify_result ? 'category_fit') and jsonb_typeof(verify_result->'requirements')='array' and jsonb_array_length(verify_result->'requirements')>0 and posting_id = any($5)", [u.id, u.pv, sig, u.version, survivors.map((x) => x.c.id)])).rows;
    const by = new Map(rows.map((r) => [r.posting_id, r]));
    const catItems: { s: (typeof survivors)[number]; r: (typeof rows)[number] }[] = [];
    const sysTok = Math.ceil(categoryOnlySystem(cats).length / 4);
    for (let i = survivors.length - 1; i >= 0; i--) {
      const r = by.get(survivors[i]!.c.id); if (!r) continue;
      const sv = survivors[i]!; survivors.splice(i, 1);
      if (r.category === "other") { catOnly.none++; continue; }
      catItems.push({ s: sv, r });
      catOnly.count++; catOnly.tokensIn += sysTok + Math.ceil(categoryOnlyUser({ company: "", title: "", category: r.category, role_summary: r.summary }).length / 4) + 20; catOnly.tokensOut += 3;
    }
    if (opts.categoryCaller && catItems.length) {
      const cachePoolC = opts.cachePool ?? pool;
      const system = categoryOnlySystem(cats); const cu = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, failed: 0 }; const done: { id: string; cf: string }[] = [];
      let k = 0;
      await Promise.all(Array.from({ length: opts.concurrency ?? 12 }, async () => {
        while (k < catItems.length) {
          const it = catItems[k++]!;
          try {
            const r = await opts.categoryCaller!(system, categoryOnlyUser({ company: it.s.c.company, title: it.s.c.title, category: it.r.category, role_summary: it.r.summary }));
            cu.calls++; cu.input += r.usage.input; cu.output += r.usage.output; cu.cacheRead += r.usage.cacheRead; cu.cacheWrite += r.usage.cacheWrite;
            const w = r.text.trim().toLowerCase().match(/\b(core|adjacent|none)\b/)?.[1];
            if (!w) { cu.failed++; continue; }
            done.push({ id: it.s.c.id, cf: w });
          } catch { cu.failed++; }
          if (k % 100 === 0) log(`category-only ${k}/${catItems.length}`);
        }
      }));
      await recordSpend(VERIFY_MODEL, { ...cu }, { purpose: "verify", batch: false });
      const cfBy = new Map(done.map((d) => [d.id, d.cf]));
      for (const it of catItems) {
        const cf = cfBy.get(it.s.c.id); if (!cf) continue;
        const stored = (await pool.query<{ verify_result: CheckedVerify }>("select verify_result from matches where user_id=$1 and posting_id=$2", [u.id, it.s.c.id])).rows[0]?.verify_result; if (!stored) continue;
        const lf = levelFitFromFacts(crit.hard, it.s.c.facts, it.s.c.title, candYoe) ?? "match";
        const v = { ...stored, category_fit: cf, level_fit: lf } as CheckedVerify;
        const ok = v.category !== "other" && categoryTitleOk(cats.find((c) => c.name === v.category), it.s.c.title, it.s.c.company, roleTextOf(v));
        const score = ok ? rankScore(crit, { fit: v.fit, category_fit: v.category_fit, level_fit: v.level_fit, company: it.s.c.company, category: v.category, facts: it.s.c.facts, reqs: v.requirements, posted: it.s.c.posted, anchor: it.s.c.last_seen, now: new Date(), title: it.s.c.title, candidateYoe: candYoe, location: it.s.c.location }).score : null;
        await pool.query("update matches set verify_result = verify_result || $3::jsonb, score = $4 where user_id=$1 and posting_id=$2", [u.id, it.s.c.id, JSON.stringify({ category_fit: v.category_fit, level_fit: v.level_fit }), score]);
        await cachePoolC.query("insert into verify_cache (user_id, posting_id, verify_sig, result) values ($1,$2,$3,$4) on conflict (user_id, posting_id, verify_sig) do update set result = excluded.result, created_at = now()", [u.id, it.s.c.id, sig, JSON.stringify(v)]);
      }
      const ccost = Number(costUsd(VERIFY_MODEL, cu).toFixed(4));
      log(`category-only: ${done.length}/${catItems.length} done, ${cu.failed} failed, $${ccost}`);
      Object.assign(catOnly, { done: done.length, failed: cu.failed, cost_usd: ccost });
    }
  }

  // ---- verify cache: a verification is reused for the same (user, posting, profile version + enabled categories); only a profile / category change or a new posting verifies again ----
  const cacheSig = opts.stagedProfile ? `${verifySignature(u.pv, cats)}:${fnv1a(u.resume_text)}` : verifySignature(u.pv, cats);
  const cachePool = opts.cachePool ?? pool;
  const cachedVerified: { s: (typeof survivors)[number]; v: CheckedVerify }[] = [];
  if (survivors.length) {
    const hit = new Map((await cachePool.query<{ posting_id: string; result: CheckedVerify }>("select posting_id, result from verify_cache where user_id=$1 and verify_sig=$2 and posting_id = any($3)", [u.id, cacheSig, survivors.map((s2) => s2.c.id)])).rows.map((r) => [r.posting_id, r.result]));
    for (let i = survivors.length - 1; i >= 0; i--) { const v = hit.get(survivors[i]!.c.id); if (v) { cachedVerified.push({ s: survivors[i]!, v }); survivors.splice(i, 1); } }
    if (cachedVerified.length) log(`verify cache: ${cachedVerified.length} reused, ${survivors.length} to verify`);
  }

  // ---- cap: no similarity gate below the cap; over the cap, rank (embeddings absent -> tag strength, boost, recency) ----
  const cap = opts.capOverride ?? crit.output.verify_cap;
  // verify priority: deadline within the tiering window (soonest first) -> newest (by day first seen) -> pre-score (tag strength, then preference multipliers)
  const dlDays = (x: (typeof survivors)[number]) => { const d = x.c.facts.deadline; if (!d) return 1e9; const n = Math.ceil((new Date(`${d}T23:59:59Z`).getTime() - Date.now()) / 864e5); return n >= 0 && n <= (crit.rank.tiering?.deadline_days ?? 14) ? n : 1e9; };
  const day = (x: (typeof survivors)[number]) => Math.floor(+x.c.first_seen / 864e5);
  const cmp = (a: (typeof survivors)[number], b: (typeof survivors)[number]) =>
    dlDays(a) - dlDays(b) || day(b) - day(a)
    || b.tagScore - a.tagScore || (multipliers(crit.rank, { company: b.c.company, facts: b.c.facts, reqs: [] }).total - multipliers(crit.rank, { company: a.c.company, facts: a.c.facts, reqs: [] }).total);
  // Over the cap, share verify slots fairly across the user's categories (round-robin by tag strength) so a big
  // category can't starve a small one. Embeddings, when available, replace the tag-strength order within each category.
  const first = survivors.filter((s2) => recheck.has(s2.c.id)), rest = survivors.filter((s2) => !recheck.has(s2.c.id));
  let toVerify = [...first, ...rest];
  if (toVerify.length > cap) {
    const perCat = cats.map((cat) => rest.filter((s2) => s2.catNames.has(cat.name)).sort(cmp));
    const seen = new Set<string>();
    toVerify = first.slice(0, cap);
    for (let k = 0; toVerify.length < cap && perCat.some((l) => k < l.length); k++)
      for (const l of perCat) { const s2 = l[k]; if (s2 && !seen.has(s2.c.id) && toVerify.length < cap) { seen.add(s2.c.id); toVerify.push(s2); } }
  }
  log(`survivors ${survivors.length}, verifying ${toVerify.length}`);
  if (opts.estimateOnly) return { outDir: "", report: { funnel: { open_postings: openTotal, loaded_after_sql_filters: cands.length, passed_hard_filters: afterHard.length, matched_category_tags: survivors.length + alreadyVerified, already_verified: alreadyVerified, reused_from_cache: cachedVerified.length, would_verify: toVerify.length } } };
  await loadFull(pool, toVerify.map((s) => s.c));                  // description + requirement text only for what is actually verified
  { const n = await hydrateRows(pool, toVerify.map((s) => s.c)); if (n) log(`re-fetched ${n} pruned descriptions`); }

  // ---- stage 4: verify ----
  const system = verifySystem(u.resume_text, cats, candidateNotes);
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, failed: 0 };
  const verified: { s: (typeof survivors)[number]; v: CheckedVerify }[] = [];
  let spent = 0;
  const maxCost = opts.maxCostUsd ?? 5;
  // failures that mean the call itself didn't work (API/credit/network error, empty batch result) vs a model answer we couldn't use
  let apiErrors = 0, skippedBudget = 0, errorSample: string | null = null;
  const apiError = (msg: string) => { apiErrors++; errorSample ??= msg.replace(/\s+/g, " ").slice(0, 200); };
  const wanted = toVerify.length;
  const usedBatch = !!opts.batchVerifier && !(opts.syncBelow && toVerify.length <= opts.syncBelow);       // the price actually paid: batch only when the batch path ran
  if (maxCost <= 0) { skippedBudget += toVerify.length; toVerify = []; }
  else if (usedBatch) { const fit = Math.floor(maxCost / 0.0005); if (toVerify.length > fit) { skippedBudget += toVerify.length - fit; toVerify = toVerify.slice(0, fit); } }   // a batch can't be stopped once submitted
  const handle = (s: (typeof toVerify)[number], r: VerifyCall) => {
    usage.calls++; usage.input += r.usage.input; usage.output += r.usage.output; usage.cacheRead += r.usage.cacheRead; usage.cacheWrite += r.usage.cacheWrite;
    spent += costUsd(VERIFY_MODEL, { input: r.usage.input, output: r.usage.output, cacheRead: r.usage.cacheRead, cacheWrite: r.usage.cacheWrite }, { batch: usedBatch });
    const parsed = VerifyOutput.safeParse(r.out);
    if (!parsed.success || r.stopReason === "refusal" || r.stopReason === "max_tokens") { usage.failed++; if (!r.usage.input && !r.usage.output) apiError(`no model response (${r.stopReason ?? "empty"})`); return; }
    verified.push({ s, v: checkVerify(parsed.data, s.c.facts, u.resume_text, cats) });
  };
  if (usedBatch && toVerify.length) {
    const results = await opts.batchVerifier!(system, toVerify.map((s) => verifyUser(s.c, s.c.facts)));
    toVerify.forEach((s, idx) => handle(s, results[idx]!));
  } else if (toVerify.length) {
    let i = 0;
    await Promise.all(Array.from({ length: opts.concurrency ?? 12 }, async () => {
      while (i < toVerify.length) {
        const s = toVerify[i++]!;
        if (i % 20 === 0) log(`verify ${i}/${toVerify.length} spent $${spent.toFixed(3)}`);
        if (spent >= maxCost) { skippedBudget++; continue; }
        try { handle(s, await opts.verifier(system, verifyUser(s.c, s.c.facts))); } catch (e) { usage.failed++; apiError((e as Error).message ?? String(e)); }
      }
    }));
  }

  await recordSpend(VERIFY_MODEL, { ...usage }, { purpose: "verify", batch: usedBatch });
  for (const x of verified) await cachePool.query("insert into verify_cache (user_id, posting_id, verify_sig, result) values ($1,$2,$3,$4) on conflict (user_id, posting_id, verify_sig) do update set result = excluded.result, created_at = now()", [u.id, x.s.c.id, cacheSig, JSON.stringify(x.v)]);
  const freshVerified = verified.length;
  verified.push(...cachedVerified);

  // ---- stage 5: score (code), mix (code), render ----
  const scored = verified.filter((x) => x.v.category !== "other" && categoryTitleOk(cats.find((c) => c.name === x.v.category), x.s.c.title, x.s.c.company, roleTextOf(x.v))).map((x) => {
    const m = multipliers(crit.rank, { company: x.s.c.company, facts: x.s.c.facts, reqs: x.v.requirements });
    const rk = rankScore(crit, { fit: x.v.fit, category_fit: x.v.category_fit, level_fit: x.v.level_fit, company: x.s.c.company, category: x.v.category, facts: x.s.c.facts, reqs: x.v.requirements, posted: x.s.c.posted, anchor: x.s.c.last_seen, now: new Date(), title: x.s.c.title, candidateYoe: candYoe, location: x.s.c.location });
    return { id: x.s.c.id, category: x.v.category, score: rk.score, fit: crit.rank.tiering ? x.v.fit : undefined, m, x };
  });
  const droppedOther = verified.length - scored.length;
  {
    let stored = 0;
    for (const x of verified) {
      const sc = scored.find((y) => y.id === x.s.c.id);
      await pool.query("select upsert_match($1,$2,true,$3,$4,$5,$6,$7,$8)", [u.id, x.s.c.id, x.s.sim ?? null, JSON.stringify({ ...x.v, multipliers: sc?.m ?? null, flags: x.s.flags, via: x.s.via ?? "tags" }), sc?.score ?? null, u.pv, u.version, verifySignature(u.pv, cats)]);
      stored++;
    }
    const sources = (await pool.query<{ n: number }>("select count(distinct source_id)::int n from postings where closed_at is null")).rows[0]!.n;
    const lab = CUT_LABEL(crit);
    const lines = [
      `Checked ${openTotal.toLocaleString("en-US")} open postings across ${sources} employer boards and job feeds.`,
      `Cut: ${Object.entries(cuts).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n.toLocaleString("en-US")} ${lab[k as keyof typeof lab] ?? k}`).join("; ")}.`,
    ];
    const live = { user: opts.label, funnel: { open_postings: openTotal, loaded_after_sql_filters: cands.length, passed_hard_filters: afterHard.length, matched_category_tags: survivors.length + alreadyVerified, already_verified: alreadyVerified, verified_now: freshVerified, reused_from_cache: cachedVerified.length, category_only: catOnly, verify_failed: usage.failed, verify_api_errors: apiErrors, verify_skipped_budget: skippedBudget, verify_wanted: wanted, fresh_verifies: freshVerified, dropped_other: droppedOther, stored }, cut_reasons: cuts, embedding_fallback: embeddingReport, tokens_and_cost: { model: VERIFY_MODEL, batch: usedBatch, ...usage, cost_usd: Number(costUsd(VERIFY_MODEL, { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite }, { batch: usedBatch }).toFixed(4)) }, verify_error_sample: errorSample, degraded: wanted > 0 && verified.length === 0, search_summary_lines: lines };
    await pool.query("insert into runs (stage, user_id, model, input_tokens, output_tokens, cache_read_tokens, calls, stats, finished_at) values ('match',$1,$2,$3,$4,$5,$6,$7,now())", [u.id, VERIFY_MODEL, usage.input, usage.output, usage.cacheRead, usage.calls, live]);
    return { outDir: "", report: live };
  }
}
