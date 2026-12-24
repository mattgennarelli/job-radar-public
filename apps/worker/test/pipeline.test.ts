import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { BatchApi, BatchRequest } from "../src/batch.js";
import { anthropicBatchVerifier, dryRunUser, type Verifier } from "../src/pipeline.js";
import { seedUser } from "../src/users.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>;
beforeAll(async () => ({ pool, stop } = await startTestDb()), 60_000);
afterAll(async () => stop?.());

const seedFile = (f: string) => readFileSync(new URL(`../../../data/fixtures/${f}`, import.meta.url), "utf8");
const facts = (tags: string[]) => ({
  seniority: "analyst", employment_type: "full_time", yoe_min: 1, yoe_max: null, pay_min: null, pay_max: null, pay_period: null,
  locations: [{ city: "Dallas", state: "TX", country: "US" }], workplace: "onsite", remote_scope: null, start_date: null, function_tags: tags, requirements: [],
});

beforeEach(async () => {
  await pool.query("truncate runs, posting_extracts, postings, sources, matches, criteria, profiles, users restart identity cascade");
  await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
  const rows: [number, string, string[]][] = [[0, "Direct Lending Analyst", ["demand_planning"]], [1, "Loan Portfolio Credit Analyst", ["something_else"]], [2, "Barista Trainer", ["hospitality"]]];
  for (const [i, title, tags] of rows) {
    await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) values ($1,1,'Acme',$2,'Dallas, TX',$3,'desc',$1)", [`greenhouse:a:${i}`, title, `https://real.test/${i}`]);
    await pool.query("insert into posting_extracts (posting_id, facts, model) values ($1,$2,'test')", [`greenhouse:a:${i}`, facts(tags)]);
  }
  const crit = JSON.parse(seedFile("../fixtures/engine_criteria.json"));
  crit.match = { embedding_threshold: 0.5 };
  await seedUser(pool, { email: "u@test", timezone: "UTC", plan: "free", resumeText: "line one\nline two", parsedProfile: {}, criteria: crit });
});

const verifier: Verifier = async () => ({ out: { category: "Supply Chain Planning", category_fit: "core", level_fit: "match", fit: 80, role_summary: "s", why_fit: "w", requirements: [] }, usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 }, stopReason: "end_turn" });
// credit-ish text -> axis 0, M&A/equity-ish -> axis 1, anything else -> axis 2 (no category lives there)
const embedder = async (texts: string[]) => texts.map((t) => (/credit|lending/i.test(t) ? [1, 0, 0] : /M&A|valuation|equity/i.test(t) ? [0, 1, 0] : [0, 0, 1]));
const run = (extra: object = {}) => dryRunUser(pool, "u@test", { verifier, outRoot: mkdtempSync("/tmp/jrout."), label: "t", ...extra });

describe("embedding fallback", () => {
  it("tags only: a posting with no tag overlap is cut even if it reads like the category", async () => {
    const { report } = await run({ embedder: null });
    // threshold configured but no embedder -> skipped, reported, nothing admitted
    expect((report.funnel as any).matched_category_tags).toBe(1);
    expect((report.embedding_fallback as any).skipped).toMatch(/no embedder/);
  });
  it("admits the semantically close posting at the threshold, not the far one; reports counts at several thresholds", async () => {
    const { report } = await run({ embedder, thresholds: [0.3, 0.6, 0.99] });
    const fb = report.embedding_fallback as any;
    expect(fb.candidates).toBe(2);
    expect(fb.admitted).toBe(1);
    expect(fb.extra_admitted_at).toEqual({ "0.3": 1, "0.6": 1, "0.99": 1 });
    expect((report.funnel as any).matched_category_tags).toBe(2);
    expect((report.cut_reasons as any).no_category_match).toBe(1);
    // embeddings were stored for reuse
    expect((await pool.query("select count(*)::int n from posting_extracts where embedding is not null")).rows[0].n).toBe(2);
  });
  it("threshold off (null) still lets you measure thresholds without admitting anything", async () => {
    await pool.query("update criteria set config = jsonb_set(config, '{match}', '{\"embedding_threshold\": null}')");
    const { report } = await run({ embedder, thresholds: [0.5] });
    expect((report.embedding_fallback as any)).toMatchObject({ admitted: 0, extra_admitted_at: { "0.5": 1 } });
    expect((report.funnel as any).matched_category_tags).toBe(1);
  });
});

describe("batch verify", () => {
  it("one batch request per posting, results mapped back in order, billed at half price", async () => {
    const created: BatchRequest[][] = [];
    const api: BatchApi = {
      async create(r) { created.push(r); return { id: "b1" }; },
      async status() { return { done: true, counts: {} }; },
      async *results() {
        for (const r of created[0]!)
          yield { custom_id: r.custom_id, type: "succeeded" as const, message: { content: [{ type: "text", text: JSON.stringify({ category: "Supply Chain Planning", category_fit: "core", level_fit: "match", fit: 80, role_summary: "s", why_fit: "w", requirements: [] }), citations: null } as never], stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 200 } } };
      },
    };
    const { report } = await run({ batchVerifier: anthropicBatchVerifier(api, undefined, { sleep: async () => {} }), embedder: null });
    expect(created[0]).toHaveLength(1);
    expect(created[0]![0]!.params.system).toBeDefined();
    const tc = report.tokens_and_cost as any;
    expect(tc.batch).toBe(true);
    expect(tc.cost_usd).toBeCloseTo(0.5 * (1000 * 0.1 + 200 * 0.5) / 1e6, 6);
    expect((report.funnel as any).stored).toBe(1);
  });
});

describe("verify cache (per user, posting, profile version + enabled categories)", () => {
  const counting = () => { let n = 0; const v: Verifier = async (...a) => { n++; return verifier(...a); }; return { v, calls: () => n }; };
  it("a second run reuses stored results: no model call, same stored matches", async () => {
    const c = counting();
    const a = await run({ verifier: c.v });
    const first = c.calls();
    expect(first).toBeGreaterThan(0);
    const b = await run({ verifier: c.v });
    expect(c.calls()).toBe(first);
    expect((b.report.funnel as any).verified_now).toBe(0);
    expect((await pool.query("select count(*)::int n from verify_cache")).rows[0].n).toBe(first);
    expect((a.report.funnel as any).stored).toBe(first);
  });
  it("survives a rolled-back dry run: results written through the outside pool are still there for the next one", async () => {
    const c = counting();
    const client = await pool.connect();
    await client.query("begin");
    await dryRunUser(client as unknown as pg.Pool, "u@test", { verifier: c.v, cachePool: pool, outRoot: mkdtempSync("/tmp/jrout."), label: "t" });
    await client.query("rollback"); client.release();
    expect((await pool.query("select count(*)::int n from matches")).rows[0].n).toBe(0);           // the dry run left nothing in matches
    const first = c.calls();
    await run({ verifier: c.v });
    expect(c.calls()).toBe(first);                                                                    // ...but did not need to verify again
  });
  it("a profile change or a new posting verifies again; a ranking-weight edit does not", async () => {
    const c = counting();
    await run({ verifier: c.v });
    const n0 = c.calls();
    await pool.query("update criteria set config = jsonb_set(config, '{rank,seniority_weights,analyst}', '0.9')");
    await run({ verifier: c.v });
    expect(c.calls()).toBe(n0);                                                                       // weights are applied in code, never re-verified
    await pool.query("update profiles set resume_text = 'a different resume', version = version + 1");
    await run({ verifier: c.v });
    expect(c.calls()).toBe(n0 * 2);                                                                   // new profile version = new signature
    await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) values ('greenhouse:a:9',1,'Acme','Credit Analyst','Dallas, TX','https://real.test/9','d','greenhouse:a:9')");
    await pool.query("insert into posting_extracts (posting_id, facts, model) values ('greenhouse:a:9',$1,'t')", [facts(["demand_planning"])]);
    const before = c.calls();
    await run({ verifier: c.v });
    expect(c.calls()).toBe(before + 1);                                                               // only the new posting
  });
  it("a staged profile is cached apart from the saved one", async () => {
    const c = counting();
    await run({ verifier: c.v });
    const n0 = c.calls();
    await run({ verifier: c.v, stagedProfile: true });
    expect(c.calls()).toBe(n0 * 2);                                  // staged keys include the resume hash: not the saved profile's results
    await run({ verifier: c.v, stagedProfile: true });
    expect(c.calls()).toBe(n0 * 2);                                  // ...but a second staged run reuses its own
  });
});

describe("hard filters in SQL (only candidate rows leave the database)", () => {
  beforeEach(async () => {
    const crit = JSON.parse(seedFile("../fixtures/engine_criteria.json")); crit.match = { embedding_threshold: null };
    await pool.query("update criteria set config=$1 where user_id=(select id from users where email='u@test')", [JSON.stringify(crit)]);
    // extra rows each hard filter should cut: wrong city, contract, excluded seniority, stated years too high, dead deadline, ancient posting
    const extra: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ["loc", { locations: [{ city: "Denver", state: "CO", country: "US" }] }, {}],
      ["emp", { employment_type: "contract" }, {}],
      ["yrs", { yoe_min: 15 }, {}],
      ["dl", { deadline: "2020-01-01" }, {}],
      ["old", {}, { posted: "2020-01-01", last_seen: "2026-01-01" }],
    ];
    for (const [k, over, col] of extra) {
      await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key, posted) values ($1,1,'Acme','Direct Lending Analyst','Dallas, TX',$2,'desc',$1,$3)", [`greenhouse:a:${k}`, `https://real.test/${k}`, (col as any).posted ?? null]);
      await pool.query("insert into posting_extracts (posting_id, facts, model) values ($1,$2,'test')", [`greenhouse:a:${k}`, { ...facts(["demand_planning"]), ...over }]);
      if ((col as any).last_seen) await pool.query("update postings set last_seen=$2 where id=$1", [`greenhouse:a:${k}`, (col as any).last_seen]);
    }
  });
  const funnel = async (sql: boolean) => { process.env.HARD_FILTER_SQL = sql ? "1" : "0"; try { return (await run({ live: true, verifier: async () => { throw new Error("none"); }, maxCostUsd: 0 })).report.funnel as any; } finally { delete process.env.HARD_FILTER_SQL; } };
  it("returns the same survivors as the JS path; rows a hard filter or the age limit cuts never load", async () => {
    const js = await funnel(false), sql = await funnel(true);
    expect(sql.matched_category_tags).toBe(js.matched_category_tags - 1);          // only the ancient posting differs: JS verifies it and cuts it at delivery as too old
    expect(js.loaded_after_sql_filters).toBe(8);
    expect(sql.loaded_after_sql_filters).toBe(1);                                 // only the base demand_planning row: wrong city / contract / 15 years / dead deadline / ancient / no category tag never load
    expect(sql.open_postings).toBe(8);
  });
});
