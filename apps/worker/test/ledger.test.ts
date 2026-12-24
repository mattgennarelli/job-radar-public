import { readFileSync, mkdtempSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dailyAlreadyCompleted, runDaily } from "../src/daily.js";
import { reuseTwins } from "../src/extract.js";
import { runIngest } from "../src/ingest.js";
import { alertOnce, installLedger, recordSpend, spentToday, withSpend } from "../src/ledger.js";
import { dryRunUser, type Verifier } from "../src/pipeline.js";
import { seedUser } from "../src/users.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>;
beforeAll(async () => { ({ pool, stop } = await startTestDb()); installLedger(pool); }, 60_000);
afterAll(async () => { installLedger(null); await stop?.(); });
beforeEach(async () => { await pool.query("truncate llm_ledger, alerts_sent, runs, matches, posting_extracts, postings, sources, criteria, profiles, users restart identity cascade"); });

const seedFile = (f: string) => readFileSync(new URL(`../../../data/fixtures/${f}`, import.meta.url), "utf8");
const MODEL = "claude-haiku-5-5";

describe("spend ledger", () => {
  it("records cost; the cap sums today's spend but not one-time jobs; previews count", async () => {
    await recordSpend(MODEL, { input: 10_000_000, output: 0, calls: 10 }, { purpose: "extract" });
    const normal = await spentToday(pool);
    expect(normal).toBeGreaterThan(0.5);
    await withSpend({ purpose: "backfill", oneTime: true }, () => recordSpend(MODEL, { input: 50_000_000, output: 0, calls: 1 }, { purpose: "extract" }));
    expect(await spentToday(pool)).toBeCloseTo(normal, 4);                                // confirmed one-time job: logged, outside the cap
    await withSpend({ purpose: "preview" }, () => recordSpend(MODEL, { input: 10_000_000, output: 0, calls: 1 }, { purpose: "verify" }));
    expect(await spentToday(pool)).toBeCloseTo(normal * 2, 4);                            // a dry-run eats the daily cap like anything else
    const rows = (await pool.query("select purpose, one_time from llm_ledger order by id")).rows;
    expect(rows.map((r) => [r.purpose, r.one_time])).toEqual([["extract", false], ["backfill", true], ["preview", false]]);
  });
  it("tag derivation style call (oneTime default) is outside the cap", async () => {
    await recordSpend(MODEL, { input: 20_000_000, output: 0, calls: 1 }, { purpose: "tags", oneTime: true });
    expect(await spentToday(pool)).toBe(0);
  });
  it("alertOnce sends once per day per kind", async () => {
    const sent: string[] = [];
    const alert = async (s: string) => void sent.push(s);
    expect(await alertOnce(pool, alert, "cap-hit", "a", "b")).toBe(true);
    expect(await alertOnce(pool, alert, "cap-hit", "a", "b")).toBe(false);
    expect(await alertOnce(pool, alert, "other", "c", "d")).toBe(true);
    expect(sent).toEqual(["a", "c"]);
  });
});

describe("daily cap + failure check", () => {
  const noopBatch = { async create() { throw new Error("must not be called"); }, async status() { return { done: true, counts: {} }; }, async *results() {} };
  const deps = (alerts: string[], extra: object = {}) => ({
    alert: async (s: string, b: string) => void alerts.push(`${s}: ${b}`),
    ingest: { only: ["greenhouse:a"], fetcher: async (r: { name: string }) => ({ key: r.name, ok: true, scanned: 0, postings: [], openIds: null, allowZero: false, warnings: [] }) },
    extract: { batchApi: noopBatch, system: "SYS" },
    batchVerifier: async () => [], embedder: null,
    ...extra,
  });
  const seedPending = async () => {
    await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
    await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) values ('greenhouse:a:1',1,'Acme','Credit Analyst','Dallas, TX','https://x.test/1','d','k1')");
  };

  it("cap already spent: extract and verify are skipped, the run is still ok, one alert (even over two runs)", async () => {
    await seedPending();
    await seedUser(pool, { email: "a@x.test", timezone: "UTC", plan: "free", resumeText: "r", parsedProfile: {}, criteria: JSON.parse(seedFile("../fixtures/engine_criteria.json")) });
    await recordSpend(MODEL, { input: 30_000_000, output: 0, calls: 5 }, { purpose: "extract" });          // ~$2 > $1 cap
    const alerts: string[] = [];
    const r1 = await runDaily(pool, deps(alerts));
    const r2 = await runDaily(pool, deps(alerts));
    expect(r1.failures).toEqual([]);
    expect(r1.extract).toBeUndefined();                                                                    // nothing was submitted (the batch API throws if called)
    expect(r2.failures).toEqual([]);
    expect(alerts.filter((a) => /spend cap hit/.test(a))).toHaveLength(1);
    expect(r1.match.map((m) => m.ok)).toEqual([true]);                                                     // matching/digest still ran on what is verified
    const row = (await pool.query("select stats from runs where stage='daily' order by id desc limit 1")).rows[0].stats;
    expect(row).toMatchObject({ ok: true, capHit: true });
  });

  it("a failing extract call (credit/API error) marks the daily run not-ok and alerts once", async () => {
    await seedPending();
    const alerts: string[] = [];
    const extractor = async () => { throw new Error("400 Your credit balance is too low to access the Anthropic API"); };
    const d = deps(alerts, { extract: { batchApi: noopBatch, system: "SYS", extractor } });
    const r1 = await runDaily(pool, d);
    expect(r1.failures.map((f) => f.stage)).toContain("extract-calls");
    expect(r1.failures.find((f) => f.stage === "extract-calls")!.error).toMatch(/credit balance/);
    expect(await dailyAlreadyCompleted(pool)).toBe(true);                                                  // completed (not-ok): the backup cron does not re-run it
    await runDaily(pool, d);
    expect(alerts.filter((a) => /model calls failing/.test(a))).toHaveLength(1);
  });

  it("a few unusable model answers (<10%, no API error) do not fail the run", async () => {
    await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
    await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) select 'greenhouse:a:'||g,1,'Acme','Analyst '||g,'Dallas, TX','https://x.test/'||g,'d','k'||g from generate_series(1,40) g");
    const facts = { seniority: "analyst", employment_type: "full_time", yoe_min: 1, yoe_max: null, pay_min: null, pay_max: null, pay_period: null, locations: [], workplace: "onsite", remote_scope: null, start_date: null, function_tags: ["x"], requirements: [] };
    let n = 0;
    const extractor = async () => (++n === 1 ? { facts: undefined, stopReason: "refusal", usage: { input: 10, output: 5, cacheRead: 0 } } : { facts, stopReason: "end_turn", usage: { input: 10, output: 5, cacheRead: 0 } });
    const alerts: string[] = [];
    const r = await runDaily(pool, deps(alerts, { extract: { batchApi: noopBatch, system: "SYS", extractor } }));
    expect(r.failures).toEqual([]);
  });
});

describe("verify failures and the degraded flag", () => {
  const facts = { seniority: "analyst", employment_type: "full_time", yoe_min: 1, yoe_max: null, pay_min: null, pay_max: null, pay_period: null, locations: [{ city: "Dallas", state: "TX", country: "US" }], workplace: "onsite", remote_scope: null, start_date: null, function_tags: ["demand_planning"], requirements: [] };
  beforeEach(async () => {
    await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
    await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) values ('greenhouse:a:0',1,'Acme','Direct Lending Analyst','Dallas, TX','https://real.test/0','desc','k0')");
    await pool.query("insert into posting_extracts (posting_id, facts, model) values ('greenhouse:a:0',$1,'t')", [facts]);
    const crit = JSON.parse(seedFile("../fixtures/engine_criteria.json"));
    await seedUser(pool, { email: "u@test", timezone: "UTC", plan: "free", resumeText: "line one", parsedProfile: {}, criteria: crit });
  });
  const run = (verifier: Verifier, extra: object = {}) => dryRunUser(pool, "u@test", { verifier, outRoot: mkdtempSync("/tmp/jrout."), label: "t", live: true, ...extra });

  it("API errors on verify are counted, sampled, and flag the run degraded", async () => {
    const { report } = await run(async () => { throw new Error("400 credit balance is too low"); });
    expect((report.funnel as any).verify_api_errors).toBe(1);
    expect((report as any).verify_error_sample).toMatch(/credit balance/);
    expect((report as any).degraded).toBe(true);
  });
  it("cap exhausted (maxCostUsd 0): nothing is verified, nothing counts as a failure, run is degraded", async () => {
    let calls = 0;
    const { report } = await run(async () => { calls++; throw new Error("x"); }, { maxCostUsd: 0 });
    expect(calls).toBe(0);
    expect((report.funnel as any)).toMatchObject({ verify_skipped_budget: 1, verify_failed: 0, verify_wanted: 1, fresh_verifies: 0 });
    expect((report as any).degraded).toBe(true);
  });
  it("a normal verify is not degraded", async () => {
    const ok: Verifier = async () => ({ out: { category: "Supply Chain Planning", category_fit: "core", level_fit: "match", fit: 80, role_summary: "s", why_fit: "w", requirements: [] }, usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 }, stopReason: "end_turn" });
    const { report } = await run(ok);
    expect((report as any).degraded).toBe(false);
    expect((report.funnel as any).fresh_verifies).toBe(1);
  });
  it("verification spend lands in the ledger as 'verify'", async () => {
    const ok: Verifier = async () => ({ out: { category: "Supply Chain Planning", category_fit: "core", level_fit: "match", fit: 80, role_summary: "s", why_fit: "w", requirements: [] }, usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 }, stopReason: "end_turn" });
    await run(ok);
    const r = (await pool.query("select purpose, calls, cost_usd::float c from llm_ledger")).rows;
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ purpose: "verify", calls: 1 });
    expect(r[0].c).toBeGreaterThan(0);
  });
});

describe("twin reuse", () => {
  const facts = { seniority: "analyst", employment_type: "full_time", yoe_min: 1, yoe_max: null, pay_min: null, pay_max: null, pay_period: null, locations: [], workplace: "onsite", remote_scope: null, start_date: null, function_tags: ["x"], requirements: [] };
  it("a new id with the same company + title + location gets the earlier posting's facts; others stay pending", async () => {
    await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
    await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key, first_seen, closed_at) values ('old',1,'Acme','Analyst','Dallas, TX','https://x/old','d','acme|analyst|dallas tx', now() - interval '20 days', now() - interval '1 day')");
    await pool.query("insert into posting_extracts (posting_id, facts, model) values ('old',$1,'t')", [facts]);
    await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) values ('new',1,'Acme','Analyst','Dallas, TX','https://x/new','d','acme|analyst|dallas tx'), ('other',1,'Acme','Different','Dallas, TX','https://x/o','d','acme|different|chicago il')");
    const out = await reuseTwins(pool, [{ id: "new" }, { id: "other" }]);
    expect(out.reused).toBe(1);
    expect(out.rows.map((r) => r.id)).toEqual(["other"]);
    expect((await pool.query("select facts->>'seniority' s from posting_extracts where posting_id='new'")).rows[0].s).toBe("analyst");
  });
  it("ingest: a repost keeps the closed twin's first-seen date; a brand-new posting is fresh", async () => {
    await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
    const old = new Date(Date.now() - 30 * 864e5);
    await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key, first_seen, closed_at) values ('greenhouse:a:old',1,'Acme','Analyst','Dallas, TX','https://x/old','d','acme|analyst|dallas tx',$1, now() - interval '2 days')", [old]);
    const p = (id: string, title: string) => ({ id, company: "Acme", title, location: "Dallas, TX", url: `https://x/${id}`, posted: null, description: "d", viaAggregator: false, feedMeta: {} });
    await runIngest(pool, { only: ["greenhouse:a"], fetcher: async (r: { name: string }) => ({ key: r.name, ok: true, scanned: 2, postings: [p("greenhouse:a:repost", "Analyst"), p("greenhouse:a:fresh", "Associate")], openIds: null, allowZero: false, warnings: [] }) });
    const rows = (await pool.query("select id, first_seen from postings where id in ('greenhouse:a:repost','greenhouse:a:fresh')")).rows;
    const by = Object.fromEntries(rows.map((r) => [r.id, +r.first_seen]));
    expect(Math.abs(by["greenhouse:a:repost"] - +old)).toBeLessThan(1000);
    expect(Date.now() - by["greenhouse:a:fresh"]).toBeLessThan(60_000);
  });
});

describe("per-user verify budget and re-checks", () => {
  const facts = { seniority: "analyst", employment_type: "full_time", yoe_min: 1, yoe_max: null, pay_min: null, pay_max: null, pay_period: null, locations: [{ city: "Dallas", state: "TX", country: "US" }], workplace: "onsite", remote_scope: null, start_date: null, function_tags: ["demand_planning"], requirements: [] };
  const answer = { category: "Supply Chain Planning", category_fit: "core", level_fit: "match", fit: 80, role_summary: "s", why_fit: "w", requirements: [] };
  const usage = { input: 200_000, output: 1000, cacheRead: 0, cacheWrite: 0 };
  const ok: Verifier = async () => ({ out: answer, usage, stopReason: "end_turn" });
  const crit = () => JSON.parse(seedFile("../fixtures/engine_criteria.json"));
  const addUser = (email: string) => seedUser(pool, { email, timezone: "UTC", plan: "free", resumeText: "line one", parsedProfile: {}, criteria: crit() });
  const addPosting = async (i: number, tags = facts.function_tags, title = "Planning Analyst") => {
    await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) values ($1,1,$2,$3,'Dallas, TX',$4,'desc',$1)", [`greenhouse:a:${i}`, `Co${i}`, title, `https://real.test/${i}`]);
    await pool.query("insert into posting_extracts (posting_id, facts, model) values ($1,$2,'t')", [`greenhouse:a:${i}`, { ...facts, function_tags: tags }]);
  };
  beforeEach(async () => { await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')"); });

  const deps = (extra: object) => ({
    alert: async () => {}, extract: { batchApi: { async create() { throw new Error("no extract expected"); }, async status() { return { done: true, counts: {} }; }, async *results() {} }, system: "SYS" },
    ingest: { only: ["none"] }, batchVerifier: async () => [], embedder: null, ...extra,
  });
  it("one user's backlog can't use up another user's share of the daily cap", async () => {
    for (let i = 0; i < 40; i++) await addPosting(i);
    await addUser("a@test"); await addUser("b@test");
    await runDaily(pool, deps({ verifier: ok, syncMaxVerify: 1000, capUsdPerDay: 1 }));
    const n = (await pool.query("select u.email, count(*)::int n from matches m join users u on u.id=m.user_id group by 1 order by 1")).rows;
    expect(n.map((r) => r.email)).toEqual(["a@test", "b@test"]);
    expect(n[0]!.n).toBeLessThan(40);
    expect(n[1]!.n).toBeGreaterThan(0);
  });

  it("matches from before an edit are verified again first, even without a matching tag", async () => {
    await addPosting(1);
    const user = await addUser("u@test");
    const run = () => dryRunUser(pool, "u@test", { verifier: ok, outRoot: mkdtempSync("/tmp/jrout."), label: "t", live: true });
    await run();
    const before = (await pool.query("select verify_sig from matches where user_id=$1", [user])).rows[0]!.verify_sig;
    // the category now searches for different work entirely
    await pool.query("update criteria set config = jsonb_set(jsonb_set(config, '{categories,0,function_tags}', '[\"something_else\"]'), '{categories,0,description}', '\"Changed\"'), prior_sigs = $2 where user_id=$1", [user, [before]]);
    await run();
    const after = (await pool.query("select verify_sig from matches where user_id=$1", [user])).rows[0]!.verify_sig;
    expect(after).not.toBe(before);
  });
});
