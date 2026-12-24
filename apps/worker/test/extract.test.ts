import type { PostingFacts } from "@job-radar/core";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { embedMissing, voyageEmbedder } from "../src/embed.js";
import { assertRunSize, estimateCost, trimToBudget, pendingPostings, runExtract, runExtractBatch, selectPending, claimRows, type Extractor } from "../src/extract.js";
import { batchKey, type BatchApi, type BatchRequest, type BatchResultItem } from "../src/batch.js";
import { buildPrefilter, CriteriaConfig } from "@job-radar/core";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>;
beforeAll(async () => ({ pool, stop } = await startTestDb()), 60_000);
afterAll(async () => stop?.());

const facts: PostingFacts = {
  seniority: "analyst", employment_type: "full_time", yoe_min: 2, yoe_max: null, pay_min: null, pay_max: null, pay_period: null,
  locations: [{ city: "Dallas", state: "TX", country: "US" }], workplace: "hybrid", remote_scope: null, start_date: null,
  function_tags: ["demand_planning"], requirements: [],
};
const ok: Extractor = async () => ({ facts, stopReason: "end_turn", usage: { input: 1000, output: 300, cacheRead: 0 } });

async function seed(n: number, over: { closed?: boolean } = {}) {
  await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse') on conflict do nothing");
  for (let i = 0; i < n; i++)
    await pool.query(
      "insert into postings (id, source_id, company, title, location, url, description, dedupe_key, closed_at) values ($1,1,'Acme',$2,'Dallas, TX',$3,'desc',$1, $4)",
      [`greenhouse:a:${i}`, `Analyst ${i}`, `https://jobs.test/${i}`, over.closed ? new Date() : null],
    );
}
beforeEach(async () => { await pool.query("truncate runs, posting_extracts, postings, sources restart identity cascade"); });

describe("extract", () => {
  it("extracts each open posting once; second run does nothing (extract-once)", async () => {
    await seed(3);
    let calls = 0;
    const counting: Extractor = async (i) => { calls++; return ok(i); };
    const s1 = await runExtract(pool, { extractor: counting });
    expect(s1).toMatchObject({ attempted: 3, extracted: 3, failed: 0 });
    const s2 = await runExtract(pool, { extractor: counting });
    expect(s2.attempted).toBe(0);
    expect(calls).toBe(3);
    expect((await pool.query("select seniority, yoe_min from posting_extracts limit 1")).rows[0]).toEqual({ seniority: "analyst", yoe_min: "2" });
  });

  it("skips closed postings; logs tokens + cost to runs", async () => {
    await seed(2); await seed(0);
    await pool.query("update postings set closed_at = now() where id = 'greenhouse:a:1'");
    const s = await runExtract(pool, { extractor: ok });
    expect(s.attempted).toBe(1);
    const run = (await pool.query("select stage, model, input_tokens, output_tokens, calls, stats from runs")).rows[0];
    expect(run).toMatchObject({ stage: "extract", model: "claude-haiku-5-5", input_tokens: 1000, output_tokens: 300, calls: 1 });
    expect(run.stats.costUsd).toBeCloseTo((1000 * 0.1 + 300 * 0.5) / 1e6, 10);
  });

  it("failures (refusal, max_tokens, schema-invalid, thrown) are not stored and retry next run", async () => {
    await seed(4);
    const modes = ["refusal", "max_tokens", "bad", "throw"];
    let k = 0;
    const flaky: Extractor = async () => {
      const m = modes[k++]!;
      if (m === "throw") throw new Error("overloaded");
      if (m === "bad") return { facts: { seniority: "ceo" }, stopReason: "end_turn", usage: { input: 10, output: 10, cacheRead: 0 } };
      return { facts: undefined, stopReason: m, usage: { input: 10, output: 10, cacheRead: 0 } };
    };
    const s = await runExtract(pool, { extractor: flaky, concurrency: 1 });
    expect(s).toMatchObject({ extracted: 0, failed: 4 });
    expect((await pendingPostings(pool)).length).toBe(4);
  });

  it("max-cost budget stops new calls", async () => {
    await seed(5);
    const pricey: Extractor = async () => ({ facts, stopReason: "end_turn", usage: { input: 1_000_000, output: 0, cacheRead: 0 } });   // $0.10 each
    const s = await runExtract(pool, { extractor: pricey, concurrency: 1, maxCostUsd: 0.15 });
    expect(s.attempted).toBe(2);
    expect(s.skippedForBudget).toBe(3);
  });

  it("dry run counts what it would extract: no model call, nothing written", async () => {
    await seed(2);
    const s = await runExtract(pool, { extractor: async () => { throw new Error("a dry run must not call the model"); }, dryRun: true });
    expect(s).toMatchObject({ wouldExtract: 2, attempted: 0, extracted: 0, failed: 0 });
    expect((await pool.query("select count(*)::int n from posting_extracts")).rows[0].n).toBe(0);
    expect((await pool.query("select count(*)::int n from runs")).rows[0].n).toBe(0);
  });

  it("estimateCost is a sane pre-flight number", async () => {
    await seed(10);
    const e = estimateCost(await pendingPostings(pool), 6000);
    expect(e.postings).toBe(10);
    expect(e.costUsd).toBeGreaterThan(0);
  });
  it("a pruned (null) description is priced at the typical hydrated length, not as empty", () => {
    const row = { id: "1", company: "c", title: "t", location: null, posted: null, feed_meta: {}, source: "s" };
    const pruned = estimateCost([{ ...row, description: null }], 6000), full = estimateCost([{ ...row, description: "x".repeat(6200) }], 6000);
    expect(Math.abs(pruned.inputTokens - full.inputTokens) / full.inputTokens).toBeLessThan(0.05);
  });
});

describe("embeddings are optional", () => {
  it("no embedder -> returns null and touches nothing", async () => {
    await seed(1);
    await runExtract(pool, { extractor: ok });
    expect(await embedMissing(pool, null)).toBeNull();
    expect((await pool.query("select count(*)::int n from posting_extracts where embedding is null")).rows[0].n).toBe(1);
  });
  it("voyage client shape (fake fetch)", async () => {
    let body: any;
    const f = (async (_u: string, init: RequestInit) => { body = JSON.parse(init.body as string); return new Response(JSON.stringify({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] })); }) as unknown as typeof fetch;
    const out = await voyageEmbedder("k", f)(["a", "b"]);
    expect(body).toMatchObject({ model: "voyage-3.5", input: ["a", "b"] });
    expect(out).toEqual([[1, 0], [0, 1]]);
  });
});

function fakeBatch(respond: (r: BatchRequest) => BatchResultItem) {
  const created: BatchRequest[][] = [];
  const api: BatchApi = {
    async create(reqs) { created.push(reqs); return { id: `b${created.length}` }; },
    async status() { return { done: true, counts: {} }; },
    async *results(id) { for (const r of created[Number(id.slice(1)) - 1]!) yield respond(r); },
  };
  return { api, created };
}
const okItem = (r: BatchRequest): BatchResultItem => ({ custom_id: r.custom_id, type: "succeeded", message: { content: [{ type: "text", text: JSON.stringify(facts), citations: null } as never], stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 300 } } });

describe("batch extract", () => {
  it("submits one request per pending posting, stores results, bills at half price, logs batch ids", async () => {
    await seed(3);
    const { api, created } = fakeBatch(okItem);
    const st = await runExtractBatch(pool, { batchApi: api, system: "SYS", sleep: async () => {} });
    expect(created).toHaveLength(1);
    expect(created[0]!.map((r) => r.custom_id).sort()).toEqual(["greenhouse:a:0", "greenhouse:a:1", "greenhouse:a:2"].map(batchKey).sort());
    for (const r of created[0]!) expect(r.custom_id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(created[0]![0]!.params.model).toBe("claude-haiku-5-5");
    expect(st).toMatchObject({ extracted: 3, failed: 0 });
    expect(st.costUsd).toBeCloseTo(3 * 0.5 * (1000 * 0.1 + 300 * 0.5) / 1e6, 10);
    expect((await pool.query("select count(*)::int n from posting_extracts")).rows[0].n).toBe(3);
    const run = (await pool.query("select stats from runs where stage='extract'")).rows[0].stats;
    expect(run.status).toBe("collected");
    expect(run.batch_ids).toEqual(["b1"]);
  });
  it("errored / expired requests are not stored and retry next run", async () => {
    await seed(2);
    const { api } = fakeBatch((r) => (r.custom_id === batchKey("greenhouse:a:1") ? { custom_id: r.custom_id, type: "errored", error: "overloaded" } : okItem(r)));
    const st = await runExtractBatch(pool, { batchApi: api, system: "SYS", sleep: async () => {} });
    expect(st).toMatchObject({ extracted: 1, failed: 1 });
    expect((await pendingPostings(pool)).map((p) => p.id)).toEqual(["greenhouse:a:1"]);
  });
  it("nothing pending -> no batch is created", async () => {
    const { api, created } = fakeBatch(okItem);
    await runExtractBatch(pool, { batchApi: api, system: "SYS" });
    expect(created).toHaveLength(0);
  });
});

describe("double-extract guard (in-flight claims)", () => {
  it("a second run (batch or sync) skips postings held by an in-flight batch; claims are released when it finishes", async () => {
    await seed(3);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { api, created } = fakeBatch(okItem);
    // wait for the first status poll, not for create(): the claims get their batch id in an update AFTER create() returns,
    // so checking right after create() raced that update under load (the flake)
    let polled!: () => void;
    const polling = new Promise<void>((r) => (polled = r));
    const slow: BatchApi = { ...api, async status() { polled(); await gate; return { done: true, counts: {} }; } };
    const first = runExtractBatch(pool, { batchApi: slow, system: "SYS", sleep: async () => {} });
    await polling;
    expect(created).toHaveLength(1);
    expect((await pool.query("select batch_id from extract_inflight")).rows.map((r) => r.batch_id)).toEqual(["b1", "b1", "b1"]);
    expect(await pendingPostings(pool)).toHaveLength(0);                                                 // selection skips claimed rows
    const second = fakeBatch(okItem);
    expect((await runExtractBatch(pool, { batchApi: second.api, system: "SYS" })).attempted).toBe(0);
    expect(second.created).toHaveLength(0);
    let syncCalls = 0;
    await runExtract(pool, { extractor: async (i) => { syncCalls++; return ok(i); } });
    expect(syncCalls).toBe(0);
    release();
    expect(await first).toMatchObject({ extracted: 3 });
    expect((await pool.query("select count(*)::int n from extract_inflight")).rows[0].n).toBe(0);
  }, 30_000);
  it("two runs selecting at the same moment cannot both claim a row; stale (26h+) claims are ignored", async () => {
    await seed(2);
    const rows = await pendingPostings(pool);
    const [a, b] = await Promise.all([claimRows(pool, rows, "claiming:a"), claimRows(pool, rows, "claiming:b")]);
    expect(a.length + b.length).toBe(2);
    await pool.query("update extract_inflight set claimed_at = now() - interval '27 hours'");
    expect(await pendingPostings(pool)).toHaveLength(2);
    expect((await claimRows(pool, rows, "claiming:c")).length).toBe(2);
  });
  it("a failure before submit releases the claims", async () => {
    await seed(2);
    const broken: BatchApi = { async create() { throw new Error("api down"); }, async status() { return { done: true, counts: {} }; }, async *results() {} };
    await expect(runExtractBatch(pool, { batchApi: broken, system: "SYS" })).rejects.toThrow("api down");
    expect(await pendingPostings(pool)).toHaveLength(2);
  });
});

describe("pre-extract filter + run guard", () => {
  const crit = (over: object) => CriteriaConfig.parse({
    hard: { locations: [{ city: "Dallas", state: "TX" }], location_mode: "local_only", workplace_allowed: ["onsite"], employment_types: ["full_time"], seniority_excluded: ["intern"], pay_floor: null, max_yoe_required: null, ...over },
    rank: { missing_required_penalty: 0.85, missing_required_floor: 0.4 },
    categories: [{ name: "A", description: "x", function_tags: ["t"] }], category_mode: { type: "weight", weights: { A: 1 } },
    output: { daily_max: 5, min_score: 50, deliver_at: "07:00", timezone: "UTC", channels: ["email"], include_search_summary: false },
  });
  it("skips postings no active user could match, logs reasons, and extracts only the rest (no LLM call for skipped)", async () => {
    await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse') on conflict do nothing");
    for (const [i, title, loc] of [[0, "Credit Analyst", "Dallas, TX"], [1, "Credit Analyst", "Denver, CO"], [2, "Summer Intern", "Dallas, TX"], [3, "Bank Teller", "Dallas, TX"], [4, "Analyst", null]] as const)
      await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) values ($1,1,'Acme',$2,$3,$4,'d',$1)", [`greenhouse:a:${i}`, title, loc, `https://x.test/${i}`]);
    const seen: string[] = [];
    const extractor: Extractor = async (input) => { seen.push(input.split("\n")[1]!); return ok(input); };
    const st = await runExtract(pool, { extractor, prefilter: buildPrefilter([crit({})], ["teller"]) });
    expect(st.attempted).toBe(2);                                   // Dallas analyst + unknown-location analyst
    expect(st.skippedByPrefilter).toEqual({ location: 1, intern_excluded: 1, title_noise: 1 });
    expect(st.considered).toBe(5);
    expect(seen).toHaveLength(2);
  });
  it("a second user who wants Denver keeps those postings in play (union of users)", async () => {
    await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse') on conflict do nothing");
    await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) values ('greenhouse:a:1',1,'Acme','Credit Analyst','Denver, CO','https://x.test/1','d','k')");
    const denver = crit({ locations: [{ city: "Denver", state: "CO" }] });
    expect((await selectPending(pool, { prefilter: buildPrefilter([crit({})]) })).rows).toHaveLength(0);
    expect((await selectPending(pool, { prefilter: buildPrefilter([crit({}), denver]) })).rows).toHaveLength(1);
  });
  it("large runs need explicit confirmation", async () => {
    expect(() => assertRunSize(2001, "extract")).toThrow(/Ask the user/);
    expect(() => assertRunSize(2001, "extract", { confirmLarge: true })).not.toThrow();
    expect(() => assertRunSize(500, "extract")).not.toThrow();
    await seed(5);
    await expect(runExtract(pool, { extractor: ok })).resolves.toBeDefined();   // under the limit
  });
});

describe("daily carry-over + cost cap", () => {
  it("carryOverAbove processes up to the limit and leaves the rest pending (no throw)", async () => {
    await seed(5);
    const { api, created } = fakeBatch(okItem);
    const st = await runExtractBatch(pool, { batchApi: api, system: "SYS", sleep: async () => {}, carryOverAbove: 3 });
    expect(created[0]).toHaveLength(3);
    expect(st).toMatchObject({ extracted: 3, carriedOver: 2 });
    const st2 = await runExtractBatch(pool, { batchApi: api, system: "SYS", sleep: async () => {}, carryOverAbove: 3 });
    expect(st2).toMatchObject({ extracted: 2 });
    expect((await selectPending(pool, {})).rows).toHaveLength(0);
  });
  it("maxCostUsd trims a batch to the budget (a submitted batch cannot be stopped)", async () => {
    await seed(10);
    const rows = await pendingPostings(pool);
    const per = estimateCost(rows.slice(0, 1), 100, { batch: true }).costUsd;
    const t = trimToBudget(rows, 100, per * 4.5, true);
    expect(t.kept.length).toBeLessThanOrEqual(4);
    expect(t.kept.length).toBeGreaterThan(0);
    expect(t.dropped).toBe(10 - t.kept.length);
    const { api, created } = fakeBatch(okItem);
    await runExtractBatch(pool, { batchApi: api, system: "x".repeat(100), sleep: async () => {}, maxCostUsd: per * 4.5 });
    expect(created[0]!.length).toBe(t.kept.length);
  });
  it("estimator counts ~800 output tokens each (calibrated: it ran 1.6x under at 500)", async () => {
    await seed(2);
    const rows = await pendingPostings(pool);
    const e = estimateCost(rows, 0);
    const lowOut = estimateCost(rows, 0, { outTokensEach: 500 });
    expect(e.costUsd).toBeGreaterThan(lowOut.costUsd);
  });
});
