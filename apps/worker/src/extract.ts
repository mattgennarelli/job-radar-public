import { parseCriteria } from "./metros.js";
import { recordSpend } from "./ledger.js";
import { randomUUID } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { adjustSeniority, buildExtractionInput, buildPrefilter, costUsd, CriteriaConfig, EXTRACT_MODEL, parseFacts, PostingFacts, type RawForPrefilter } from "@job-radar/core";
import type pg from "pg";
import { hydrateRows } from "./hydrate.js";
import { MAX_BATCH_REQUESTS, batchKey, runBatches, textOf, type BatchApi, type BatchRequest } from "./batch.js";

export interface ExtractCall {
  facts?: unknown;
  stopReason?: string | null;
  usage: { input: number; output: number; cacheRead: number };
}
/** One model call for one posting. Injectable so tests never touch the network. */
export type Extractor = (userInput: string) => Promise<ExtractCall>;

/** Request body shared by the synchronous and batch paths. */
export function extractParams(system: string, input: string, model = EXTRACT_MODEL): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model, max_tokens: 4096, system,
    thinking: { type: "disabled" },                         // a parser: no reasoning tokens
    output_config: { effort: "low", format: zodOutputFormat(PostingFacts) },
    messages: [{ role: "user", content: input }],
  };
}

export function anthropicExtractor(system: string, client = new Anthropic(), model = EXTRACT_MODEL): Extractor {
  return async (input) => {
    // messages.create + our own parseFacts: the SDK's parse() throws on a stray enum value and loses the posting.
    const r = await client.messages.create(extractParams(system, input, model));
    return { facts: parseJson(textOf(r.content)), stopReason: r.stop_reason, usage: { input: r.usage.input_tokens, output: r.usage.output_tokens, cacheRead: r.usage.cache_read_input_tokens ?? 0 } };
  };
}

function parseJson(t: string | undefined): unknown {
  if (!t) return undefined;
  try { return JSON.parse(t); } catch { return undefined; }
}

export interface PendingPosting { id: string; company: string; title: string; location: string | null; posted: string | null; description: string | null; feed_meta: Record<string, string | number | boolean | null>; source: string }
export type Prefilter = (p: RawForPrefilter) => { keep: true } | { keep: false; reason: string };

/** Prefilter built from every ACTIVE user's criteria (+ operator noise words). Nothing here is keyed to a user. */
export async function loadPrefilter(pool: pg.Pool, noiseWords: string[], opts: { includePaused?: boolean } = {}): Promise<{ filter: Prefilter; users: number }> {
  // EVERY user's criteria (active, paused, newly added): a posting any user could match is extracted once, so activating a paused user or adding
  // one never starts from an empty pool. (`includePaused` is kept for old callers and is now the default.)
  void opts;
  const rows = (await pool.query<{ config: unknown }>("select c.config from criteria c join users u on u.id = c.user_id")).rows;
  return { filter: buildPrefilter(rows.map((r) => parseCriteria(r.config)), noiseWords), users: rows.length };
}

export async function selectPending(pool: pg.Pool, opts: { limit?: number; sources?: string[]; prefilter?: Prefilter; /** resume: include postings claimed by the batch being resumed */ includeClaimed?: boolean; /** false = counting only: skip fetching description text (default true) */ withText?: boolean } = {}): Promise<{ rows: PendingPosting[]; skipped: Record<string, number>; considered: number }> {
  const r = await pool.query<PendingPosting>(
    `select p.id, p.company, p.title, p.location, p.posted, null::text description, p.feed_meta, s.name as source
       from postings p
       join sources s on s.id = p.source_id
       left join posting_extracts e on e.posting_id = p.id
      where e.posting_id is null and p.closed_at is null
        and ($1::text[] is null or s.name = any($1))
        and ($2::boolean or not exists (select 1 from extract_inflight f where f.posting_id = p.id and f.claimed_at > now() - interval '26 hours'))
      order by p.first_seen, p.id`,
    [opts.sources?.length ? opts.sources : null, !!opts.includeClaimed],
  );
  const skipped: Record<string, number> = {};
  let rows = r.rows;
  if (opts.prefilter) {
    rows = rows.filter((p) => {
      const v = opts.prefilter!({ title: p.title, location: p.location, company: p.company });
      if (!v.keep) skipped[v.reason] = (skipped[v.reason] ?? 0) + 1;
      return v.keep;
    });
  }
  rows = opts.limit ? rows.slice(0, opts.limit) : rows;
  // description text is the bulk of the bytes: fetch it only for the postings that survived the pre-filter and the limit
  const by = new Map(rows.map((p) => [p.id, p]));
  const ids = opts.withText === false ? [] : [...by.keys()];
  for (let i = 0; i < ids.length; i += 1000)
    for (const d of (await pool.query<{ id: string; description: string | null }>("select id, description from postings where id = any($1)", [ids.slice(i, i + 1000)])).rows) by.get(d.id)!.description = d.description;
  return { rows, skipped, considered: r.rows.length };
}

export async function pendingPostings(pool: pg.Pool, opts: { limit?: number; sources?: string[]; prefilter?: Prefilter } = {}): Promise<PendingPosting[]> {
  return (await selectPending(pool, opts)).rows;
}

/** Rough pre-flight token estimate (chars/3.6 incl. system prompt) -> cost, no API calls. */
export function estimateCost(rows: PendingPosting[], systemChars: number, opts: { batch?: boolean; outTokensEach?: number } = {}): { postings: number; inputTokens: number; costUsd: number } {
  const sys = Math.ceil(systemChars / 3.6);
  // a pruned description (null) is re-fetched before the model sees it: price it at the typical length, not as empty (the 2026-11-19 batch ran 1.33x over because of this)
  const input = rows.reduce((a, p) => a + sys + Math.ceil((buildExtractionInput({ ...p, feedMeta: p.feed_meta } as never).length + (p.description ? 0 : HYDRATED_DESC_CHARS)) / CHARS_PER_TOKEN), 0);
  return { postings: rows.length, inputTokens: input, costUsd: costUsd(EXTRACT_MODEL, { input, output: rows.length * (opts.outTokensEach ?? OUT_TOKENS_EACH) }, { batch: opts.batch }) };
}

/** Calibrated on an 8,534-posting batch: actual 6,466 input / 787 output tokens per posting vs the old 500-out guess (cost ran 1.6x over). */
export const CHARS_PER_TOKEN = 2.8;
export const OUT_TOKENS_EACH = 800;
/** Median stored description length (15.5k postings: median 6,005, mean 6,190 chars). */
export const HYDRATED_DESC_CHARS = 6200;

/** Keep the longest prefix of rows whose estimated cost fits the budget (a batch cannot be stopped once submitted). */
export function trimToBudget<T extends PendingPosting>(rows: T[], systemChars: number, maxCostUsd: number, batch: boolean): { kept: T[]; dropped: number } {
  let lo = 0, hi = rows.length;
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (estimateCost(rows.slice(0, mid), systemChars, { batch }).costUsd <= maxCostUsd) lo = mid; else hi = mid - 1; }
  return { kept: rows.slice(0, lo), dropped: rows.length - lo };
}

export const LARGE_RUN_ROWS = 2000;

/**
 * Twin reuse: a posting with the same company + normalized title + location as an already-extracted earlier posting (typically a repost
 * under a new id) gets that posting's facts and embedding copied instead of a new model call. Returns the rows that still need extraction.
 */
export async function reuseTwins<T extends { id: string }>(pool: pg.Pool, rows: T[]): Promise<{ rows: T[]; reused: number }> {
  const done = new Set<string>();
  for (let i = 0; i < rows.length; i += 2000) {
    const r = await pool.query<{ posting_id: string }>(
      `insert into posting_extracts (posting_id, facts, model, embedding, embedding_model)
         select p.id, t.facts, t.model, t.embedding, t.embedding_model from postings p
         join lateral (select e.facts, e.model, e.embedding, e.embedding_model from postings o join posting_extracts e on e.posting_id = o.id
                        where o.dedupe_key = p.dedupe_key and o.id <> p.id and o.first_seen <= p.first_seen order by o.first_seen limit 1) t on true
        where p.id = any($1)
       on conflict (posting_id) do nothing returning posting_id`, [rows.slice(i, i + 2000).map((x) => x.id)]);
    for (const x of r.rows) done.add(x.posting_id);
  }
  return { rows: rows.filter((x) => !done.has(x.id)), reused: done.size };
}

/** Atomically claim rows for this run. Returns only the rows we won; anything another run already holds (fresh claim) is dropped. */
export async function claimRows<T extends { id: string }>(pool: pg.Pool, rows: T[], token: string): Promise<T[]> {
  if (!rows.length) return rows;
  const won = new Set<string>();
  for (let i = 0; i < rows.length; i += 2000) {
    const r = await pool.query<{ posting_id: string }>(
      `insert into extract_inflight (posting_id, batch_id) select unnest($1::text[]), $2
         on conflict (posting_id) do update set batch_id = excluded.batch_id, claimed_at = now()
         where extract_inflight.claimed_at < now() - interval '26 hours'
       returning posting_id`, [rows.slice(i, i + 2000).map((x) => x.id), token]);
    for (const x of r.rows) won.add(x.posting_id);
  }
  return rows.filter((x) => won.has(x.id));
}
export async function releaseClaims(pool: pg.Pool, batchIds: string[]): Promise<void> {
  if (batchIds.length) await pool.query("delete from extract_inflight where batch_id = any($1)", [batchIds]);
}

/** Guard: a big LLM run needs an explicit go-ahead (--confirm-large), which only the user gives. */
export function assertRunSize(n: number, what: string, opts: { confirmLarge?: boolean; max?: number } = {}): void {
  const max = opts.max ?? LARGE_RUN_ROWS;
  if (n > max && !opts.confirmLarge)
    throw new Error(`${what}: ${n} items exceeds the ${max} safety limit. Ask the user, then re-run with --confirm-large.`);
}

export interface ExtractStats {
  /** postings that got an earlier twin's facts (same company + title + location) instead of a model call */ reusedTwins?: number;
  attempted: number; extracted: number; failed: number; skippedForBudget: number; carriedOver?: number;
  skippedByPrefilter: Record<string, number>; considered: number;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number;
  batch?: { ids: string[] };
  /** dry run: postings that would be sent to the model (no call is made) */ wouldExtract?: number; estimatedCostUsd?: number;
  failures: { id: string; reason: string }[];
}

export interface ExtractOpts {
  extractor?: Extractor; batchApi?: BatchApi; system?: string;
  dryRun?: boolean; limit?: number; sources?: string[]; concurrency?: number; maxCostUsd?: number; model?: string;
  prefilter?: Prefilter; confirmLarge?: boolean; /** process at most this many, carry the rest to the next run (daily) instead of failing */ carryOverAbove?: number; resumeBatchIds?: string[]; pollMs?: number; sleep?: (ms: number) => Promise<void>;
  onSample?: (p: PendingPosting, facts: PostingFacts) => void;
}

const emptyStats = (): ExtractStats => ({ attempted: 0, extracted: 0, failed: 0, skippedForBudget: 0, skippedByPrefilter: {}, considered: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, failures: [] });

async function storeOne(pool: pg.Pool, p: PendingPosting, call: ExtractCall, st: ExtractStats, model: string, opts: ExtractOpts, batch: boolean) {
  st.inputTokens += call.usage.input; st.outputTokens += call.usage.output; st.cacheReadTokens += call.usage.cacheRead;
  st.costUsd += costUsd(model, { input: call.usage.input, output: call.usage.output, cacheRead: call.usage.cacheRead }, { batch });
  if (call.stopReason === "refusal" || call.stopReason === "max_tokens" || call.facts === undefined) {
    st.failed++; st.failures.push({ id: p.id, reason: call.stopReason ?? "no parsed output" });
    return;                                                   // not stored -> retried next run
  }
  const parsed = parseFacts(call.facts);
  if (!parsed.ok) { st.failed++; st.failures.push({ id: p.id, reason: `schema: ${parsed.error}` }); return; }
  parsed.facts.seniority = adjustSeniority(p.title, parsed.facts.seniority) as typeof parsed.facts.seniority;
  if (!opts.dryRun) {
    for (let attempt = 0; ; attempt++) {                         // transient connection resets (pooler) shouldn't kill a paid batch collection
      try { await pool.query("insert into posting_extracts (posting_id, facts, model) values ($1,$2,$3) on conflict (posting_id) do nothing", [p.id, parsed.facts, model]); break; }
      catch (e) { if (attempt >= 4) throw e; await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); }
    }
  }
  st.extracted++;
  opts.onSample?.(p, parsed.facts);
}

async function logRun(pool: pg.Pool, model: string, st: ExtractStats, batch: boolean) {
  await pool.query(
    "insert into runs (stage, model, input_tokens, output_tokens, cache_read_tokens, calls, stats, finished_at) values ('extract',$1,$2,$3,$4,$5,$6,now())",
    [model, st.inputTokens, st.outputTokens, st.cacheReadTokens, st.attempted, { ...st, batch: batch ? st.batch ?? true : false, failures: st.failures.slice(0, 50) }],
  );
}

/** Dry run: count and price what would be extracted. Reads only: no model call, no write. */
async function planExtract(pool: pg.Pool, opts: ExtractOpts, batch: boolean): Promise<ExtractStats> {
  const sel = await selectPending(pool, opts);
  const est = estimateCost(sel.rows, opts.system?.length ?? 0, { batch });
  return { ...emptyStats(), considered: sel.considered, skippedByPrefilter: sel.skipped, wouldExtract: sel.rows.length, estimatedCostUsd: est.costUsd };
}

/** Synchronous extraction (interactive / small runs). */
export async function runExtract(pool: pg.Pool, opts: ExtractOpts): Promise<ExtractStats> {
  if (opts.dryRun) return planExtract(pool, opts, false);
  if (!opts.extractor) throw new Error("runExtract needs an extractor");
  const model = opts.model ?? EXTRACT_MODEL;
  const sel = await selectPending(pool, opts);
  let reused = 0;
  if (!opts.dryRun) { const t = await reuseTwins(pool, sel.rows); sel.rows = t.rows; reused = t.reused; }
  assertRunSize(sel.rows.length, "extract", opts);
  if (!opts.dryRun) await hydrateRows(pool, sel.rows);                 // a pruned description is re-fetched before the model sees the posting
  const token = `sync:${randomUUID()}`;
  if (!opts.dryRun) sel.rows = await claimRows(pool, sel.rows, token);
  const st = emptyStats();
  st.skippedByPrefilter = sel.skipped; st.considered = sel.considered; st.reusedTwins = reused;
  const maxCost = opts.maxCostUsd ?? Infinity;
  let i = 0;
  await Promise.all(Array.from({ length: opts.concurrency ?? 8 }, async () => {
    while (i < sel.rows.length) {
      const p = sel.rows[i++]!;
      if (st.costUsd >= maxCost) { st.skippedForBudget++; continue; }
      st.attempted++;
      try { await storeOne(pool, p, await opts.extractor!(buildExtractionInput({ ...p, feedMeta: p.feed_meta } as never)), st, model, opts, false); }
      catch (e) { st.failed++; st.failures.push({ id: p.id, reason: `${(e as Error).name}: ${(e as Error).message}`.slice(0, 200) }); }
    }
  }));
  await recordSpend(model, { input: st.inputTokens, output: st.outputTokens, cacheRead: st.cacheReadTokens, calls: st.attempted }, { purpose: "extract" });
  if (!opts.dryRun) { await releaseClaims(pool, [token]); await logRun(pool, model, st, false); }
  return st;
}

/** Daily path: Message Batches API (50% price). Batch ids are written to `runs` at submit so a crash can resume with --resume-batch. */
export async function runExtractBatch(pool: pg.Pool, opts: ExtractOpts): Promise<ExtractStats> {
  if (opts.dryRun) return planExtract(pool, opts, true);
  if (!opts.batchApi || !opts.system) throw new Error("runExtractBatch needs batchApi and system");
  const model = opts.model ?? EXTRACT_MODEL;
  const sel = await selectPending(pool, opts);
  let carried = 0, budgetDropped = 0, reused = 0;
  if (!opts.dryRun && !opts.resumeBatchIds) { const t = await reuseTwins(pool, sel.rows); sel.rows = t.rows; reused = t.reused; if (reused) console.log(`extract: ${reused} postings reused an earlier twin's facts (no model call)`); }
  if (opts.carryOverAbove && sel.rows.length > opts.carryOverAbove && !opts.confirmLarge) { carried = sel.rows.length - opts.carryOverAbove; sel.rows = sel.rows.slice(0, opts.carryOverAbove); console.log(`extract: ${carried} pending carried to the next run (processing ${sel.rows.length} now)`); }
  assertRunSize(sel.rows.length, "extract (batch)", opts);
  if (!opts.dryRun && sel.rows.some((r) => !r.description)) await hydrateRows(pool, sel.rows);
  if (opts.maxCostUsd !== undefined && !opts.resumeBatchIds) { const t = trimToBudget(sel.rows, opts.system.length, opts.maxCostUsd, true); sel.rows = t.kept; budgetDropped = t.dropped; if (t.dropped) console.log(`extract: ${t.dropped} postings left for later to stay under $${opts.maxCostUsd}`); }
  const token = `claiming:${randomUUID()}`;
  if (!opts.dryRun && !opts.resumeBatchIds) sel.rows = await claimRows(pool, sel.rows, token);      // rows another run holds are dropped here
  const st = emptyStats();
  st.skippedByPrefilter = sel.skipped; st.considered = sel.considered; st.skippedForBudget = budgetDropped; st.carriedOver = carried; st.reusedTwins = reused;
  if (!sel.rows.length && !opts.resumeBatchIds) return st;
  const byId = new Map(sel.rows.map((p) => [batchKey(p.id), p]));
  const requests: BatchRequest[] = sel.rows.map((p) => ({ custom_id: batchKey(p.id), params: extractParams(opts.system!, buildExtractionInput({ ...p, feedMeta: p.feed_meta } as never), model) }));
  let runId: number | null = null, submitted = false;
  const { batchIds, results } = await runBatches(opts.batchApi, requests, {
    pollMs: opts.pollMs, sleep: opts.sleep, resumeIds: opts.resumeBatchIds,
    onSubmitted: async (ids) => {
      submitted = true;
      if (!opts.dryRun) {            // claims now point at the real batch ids (chunks are submitted in row order)
        const per = MAX_BATCH_REQUESTS;
        for (let k = 0; k < ids.length; k++) await pool.query("update extract_inflight set batch_id=$1, claimed_at=now() where batch_id=$2 and posting_id = any($3)", [ids[k], token, sel.rows.slice(k * per, (k + 1) * per).map((x) => x.id)]);
      }
      if (!opts.dryRun) runId = (await pool.query<{ id: number }>("insert into runs (stage, model, stats) values ('extract',$1,$2) returning id", [model, { batch_ids: ids, status: "submitted", submitted: requests.length }])).rows[0]!.id;
    },
  }).catch(async (e) => { if (!submitted && !opts.dryRun) await releaseClaims(pool, [token]); throw e; });     // a failure before submit frees the rows; after submit the batch is still running and keeps its claims
  st.batch = { ids: batchIds };
  if (opts.resumeBatchIds) { // resumed: rebuild the id->posting map from whatever is still pending
    for (const p of (await selectPending(pool, { sources: opts.sources, includeClaimed: true })).rows) byId.set(batchKey(p.id), p);
  }
  for (const [id, r] of results) {
    const p = byId.get(id);
    if (!p) continue;
    st.attempted++;
    if (r.type !== "succeeded" || !r.message) { st.failed++; st.failures.push({ id: p.id, reason: `${r.type}${r.error ? `: ${r.error}` : ""}` }); continue; }
    await storeOne(pool, p, { facts: parseJson(textOf(r.message.content)), stopReason: r.message.stop_reason, usage: { input: r.message.usage.input_tokens, output: r.message.usage.output_tokens, cacheRead: r.message.usage.cache_read_input_tokens ?? 0 } }, st, model, opts, true);
  }
  await recordSpend(model, { input: st.inputTokens, output: st.outputTokens, cacheRead: st.cacheReadTokens, calls: st.attempted }, { purpose: "extract", batch: true });
  if (!opts.dryRun) {
    await releaseClaims(pool, [token, ...batchIds]);
    if (runId) await pool.query("update runs set input_tokens=$2, output_tokens=$3, cache_read_tokens=$4, calls=$5, stats=$6, finished_at=now() where id=$1", [runId, st.inputTokens, st.outputTokens, st.cacheReadTokens, st.attempted, { ...st, batch_ids: batchIds, status: "collected", failures: st.failures.slice(0, 50) }]);
    else await logRun(pool, model, st, true);
  }
  return st;
}
