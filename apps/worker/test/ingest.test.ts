import type { RawPosting, SourceResult } from "@job-radar/core";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ingestSource, reprobeDisabled, reconcileAggregators, runIngest, seedSources, type Fetcher, type SourceRow, seedFromYaml } from "../src/ingest.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>;
beforeAll(async () => ({ pool, stop } = await startTestDb()), 60_000);
afterAll(async () => stop?.());

const post = (id: string, over: Partial<RawPosting> = {}): RawPosting => ({
  id, company: "Acme", title: `Role ${id}`, location: "Dallas, TX", url: `https://jobs.test/${id}`,
  posted: null, description: `desc ${id}`, viaAggregator: false, feedMeta: {}, ...over,
});
const ok = (key: string, postings: RawPosting[], over: Partial<SourceResult> = {}): SourceResult => ({
  key, ok: true, scanned: postings.length, postings, openIds: postings.map((p) => p.id), allowZero: false, warnings: [], ...over,
});
const fixed = (r: SourceResult): Fetcher => async () => r;

async function row(name: string, type: SourceRow["type"] = "greenhouse"): Promise<SourceRow> {
  await seedSources(pool, [{ key: name, type, config: { name }, tags: ["finance"] }]);
  return (await pool.query<SourceRow>("select id, name, type, config, consecutive_zero_runs, enabled from sources where name = $1", [name])).rows[0]!;
}
const open = async (srcId: number) => (await pool.query("select id from postings where source_id = $1 and closed_at is null order by id", [srcId])).rows.map((r) => r.id);

beforeEach(async () => { await pool.query("truncate runs, postings, sources restart identity cascade"); });

describe("ingest", () => {
  it("inserts new postings with url exactly as the fetcher gave it; second run adds 0", async () => {
    const r = await row("greenhouse:a");
    const s1 = await ingestSource(pool, r, { fetcher: fixed(ok("greenhouse:a", [post("greenhouse:a:1"), post("greenhouse:a:2")])) });
    expect(s1).toMatchObject({ inserted: 2, closed: 0 });
    const s2 = await ingestSource(pool, r, { fetcher: fixed(ok("greenhouse:a", [post("greenhouse:a:1"), post("greenhouse:a:2")])) });
    expect(s2).toMatchObject({ inserted: 0, seenAgain: 2 });
    const urls = (await pool.query("select url from postings order by id")).rows.map((x) => x.url);
    expect(urls).toEqual(["https://jobs.test/greenhouse:a:1", "https://jobs.test/greenhouse:a:2"]);
  });

  it("marks postings closed when absent from a complete open set; reopens if they return", async () => {
    const r = await row("greenhouse:a");
    await ingestSource(pool, r, { fetcher: fixed(ok("g", [post("greenhouse:a:1"), post("greenhouse:a:2")])) });
    const s = await ingestSource(pool, r, { fetcher: fixed(ok("g", [post("greenhouse:a:1")])) });
    expect(s.closed).toBe(1);
    expect(await open(r.id)).toEqual(["greenhouse:a:1"]);
    await ingestSource(pool, r, { fetcher: fixed(ok("g", [post("greenhouse:a:1"), post("greenhouse:a:2")])) });
    expect(await open(r.id)).toEqual(["greenhouse:a:1", "greenhouse:a:2"]);
  });

  it("never closes on a failed source, a zero-result source, or an untrusted (null) open set", async () => {
    const r = await row("greenhouse:a");
    await ingestSource(pool, r, { fetcher: fixed(ok("g", [post("greenhouse:a:1")])) });
    const failed = await ingestSource(pool, r, { fetcher: fixed({ ...ok("g", []), ok: false, error: "boom" }) });
    expect(failed).toMatchObject({ ok: false, closed: 0 });
    const zero = await ingestSource(pool, r, { fetcher: fixed(ok("g", [])) });
    expect(zero).toMatchObject({ zeroRun: true, closed: 0 });
    const thrown = await ingestSource(pool, r, { fetcher: async () => { throw new Error("kaboom"); } });
    expect(thrown.ok).toBe(false);
    const untrusted = await ingestSource(pool, r, { fetcher: fixed(ok("g", [post("greenhouse:a:9")], { openIds: null })) });
    expect(untrusted.closed).toBe(0);
    expect(await open(r.id)).toEqual(["greenhouse:a:1", "greenhouse:a:9"]);
  });

  it("health counter: +1 per failed/zero run, reset on a good run; allow_zero sources aren't counted", async () => {
    const r = await row("greenhouse:a");
    await ingestSource(pool, r, { fetcher: fixed({ ...ok("g", []), ok: false, error: "x" }) });
    await ingestSource(pool, r, { fetcher: fixed(ok("g", [])) });
    const n = () => pool.query("select consecutive_zero_runs n, last_error from sources").then((q) => q.rows[0]);
    expect((await n()).n).toBe(2);
    await ingestSource(pool, r, { fetcher: fixed(ok("g", [post("greenhouse:a:1")])) });
    expect(await n()).toMatchObject({ n: 0, last_error: null });
    const az = await row("greenhouse:empty");
    await ingestSource(pool, az, { fetcher: fixed(ok("g", [], { allowZero: true })) });
    expect((await pool.query("select consecutive_zero_runs n from sources where name='greenhouse:empty'")).rows[0].n).toBe(0);
  });

  it("detail fetched once: known ids are passed to the fetcher; late description fills in but never overwrites", async () => {
    const r = await row("workday:a", "workday");
    let seenKnown: string[] = [];
    const f = (p: RawPosting): Fetcher => async (_r, ctx) => { seenKnown = [...ctx.knownDetail]; return ok("w", [p]); };
    await ingestSource(pool, r, { fetcher: f(post("workday:a:R1", { description: "first" })) });
    expect(seenKnown).toEqual([]);
    await ingestSource(pool, r, { fetcher: f(post("workday:a:R1", { description: null })) });
    expect(seenKnown).toEqual(["workday:a:R1"]);
    await ingestSource(pool, r, { fetcher: f(post("workday:a:R1", { description: "changed", url: "https://evil.test", title: "New" })) });
    const row1 = (await pool.query("select description, url, title from postings")).rows[0];
    expect(row1).toEqual({ description: "first", url: "https://jobs.test/workday:a:R1", title: "Role workday:a:R1" });
  });

  it("aggregator copies never shadow an ATS-direct posting; a later direct posting closes the aggregator copy", async () => {
    const g = await row("greenhouse:a");
    const az = await row("adzuna:chi", "adzuna");
    await ingestSource(pool, g, { fetcher: fixed(ok("g", [post("greenhouse:a:1", { company: "Acme", title: "Analyst" })])) });
    const s = await ingestSource(pool, az, { fetcher: fixed(ok("a", [post("adzuna:chi:9", { title: "Analyst", viaAggregator: true }), post("adzuna:chi:10", { title: "Other", viaAggregator: true })], { openIds: null })) });
    expect(s).toMatchObject({ inserted: 1, aggregatorDupes: 1 });
    // ATS posts "Other" later -> the Adzuna copy closes
    await ingestSource(pool, g, { fetcher: fixed(ok("g", [post("greenhouse:a:1", { title: "Analyst" }), post("greenhouse:a:2", { title: "Other" })])) });
    expect(await open(az.id)).toEqual([]);
  });

  it("cross-source twin with DIFFERENT location formatting is still detected; a different office is not", async () => {
    const g = await row("workday:a", "workday");
    const az = await row("adzuna:chi", "adzuna");
    await ingestSource(pool, g, { fetcher: fixed(ok("w", [
      post("workday:a:1", { company: "Houlihan Lokey", title: "IB Vice President | Industrials", location: "Dallas, TX, USA" }),
      post("workday:a:2", { company: "Houlihan Lokey", title: "IB Vice President | Industrials", location: "Minneapolis, MN, USA" }),
    ])) });
    const s = await ingestSource(pool, az, { fetcher: fixed(ok("a", [
      post("adzuna:chi:1", { company: "Houlihan Lokey, LLC", title: "IB Vice President | Industrials", location: "Dallas, Dallas County", viaAggregator: true }),
      post("adzuna:chi:2", { company: "Houlihan Lokey", title: "IB Vice President | Industrials", location: "Denver, Colorado", viaAggregator: true }),
    ], { openIds: null })) });
    expect(s).toMatchObject({ aggregatorDupes: 1, inserted: 1 });
    expect(await open(az.id)).toEqual(["adzuna:chi:2"]);
  });

  it("reconcileAggregators closes pre-existing aggregator copies that have an ATS twin", async () => {
    const g = await row("greenhouse:a");
    const az = await row("adzuna:chi", "adzuna");
    await ingestSource(pool, az, { fetcher: fixed(ok("a", [post("adzuna:chi:1", { title: "Analyst", viaAggregator: true })], { openIds: null })) });
    await pool.query("insert into postings (id, source_id, company, title, location, url, dedupe_key) values ('greenhouse:a:9',$1,'Acme','Analyst','Dallas, TX','https://x.test','k')", [g.id]);
    await pool.query("update postings set match_key = null");
    const r = await reconcileAggregators(pool);
    expect(r).toMatchObject({ backfilled: 2, closed: 1 });
  });

  it("adzuna postings age out after 21 days unseen (no open-set signal)", async () => {
    const az = await row("adzuna:chi", "adzuna");
    await ingestSource(pool, az, { fetcher: fixed(ok("a", [post("adzuna:chi:1", { viaAggregator: true }), post("adzuna:chi:2", { viaAggregator: true })], { openIds: null })) });
    await pool.query("update postings set last_seen = now() - interval '30 days' where id = 'adzuna:chi:1'");
    const s = await ingestSource(pool, az, { fetcher: fixed(ok("a", [post("adzuna:chi:2", { viaAggregator: true })], { openIds: null })) });
    expect(s.closed).toBe(1);
    expect(await open(az.id)).toEqual(["adzuna:chi:2"]);
  });

  it("dry run writes nothing (postings, health, runs)", async () => {
    const r = await row("greenhouse:a");
    const s = await ingestSource(pool, r, { dryRun: true, fetcher: fixed(ok("g", [post("greenhouse:a:1")])) });
    expect(s.inserted).toBe(1);
    expect((await pool.query("select count(*)::int n from postings")).rows[0].n).toBe(0);
    expect((await pool.query("select count(*)::int n from runs")).rows[0].n).toBe(0);
  });

  it("a blocked source is switched off (and back on when unmarked), and its old postings don't shadow the aggregator copy", async () => {
    await seedFromYaml(pool, "workday:\n  - {name: Acme, host: acme.wd1.myworkdayjobs.com, tenant: acme, site: x, verified: true}");
    const wd = await row("workday:acme");
    await ingestSource(pool, wd, { fetcher: fixed(ok("w", [post("workday:acme:1")])) });
    await seedFromYaml(pool, "workday:\n  - {name: Acme, host: acme.wd1.myworkdayjobs.com, tenant: acme, site: x, verified: true, blocked: true}");
    const blocked = (await pool.query("select enabled, disabled_reason from sources where name='workday:acme'")).rows[0];
    expect(blocked.enabled).toBe(false);
    expect(blocked.disabled_reason).toMatch(/^blocked/);
    await pool.query("insert into sources (name, type) values ('adzuna:e','adzuna')");
    const az = (await pool.query("select * from sources where name='adzuna:e'")).rows[0];
    const s = await ingestSource(pool, az, { fetcher: fixed(ok("a", [{ ...post("workday:acme:1"), id: "adzuna:e:1", viaAggregator: true }])) });
    expect(s).toMatchObject({ inserted: 1, aggregatorDupes: 0 });
    await seedFromYaml(pool, "workday:\n  - {name: Acme, host: acme.wd1.myworkdayjobs.com, tenant: acme, site: x, verified: true}");
    expect((await pool.query("select enabled, disabled_reason from sources where name='workday:acme'")).rows[0]).toEqual({ enabled: true, disabled_reason: null });
  });

  it("runIngest: each source fetched exactly once; one source failing doesn't affect the others; runs recorded", async () => {
    await row("greenhouse:a"); await row("greenhouse:b"); await row("greenhouse:c");
    const calls: string[] = [];
    const fetcher: Fetcher = async (r) => {
      calls.push(r.name);
      if (r.name === "greenhouse:b") throw new Error("down");
      return ok(r.name, [post(`${r.name}:1`)]);
    };
    const stats = await runIngest(pool, { fetcher });
    expect(calls.sort()).toEqual(["greenhouse:a", "greenhouse:b", "greenhouse:c"]);
    expect(stats.map((s) => [s.source, s.ok])).toEqual([["greenhouse:a", true], ["greenhouse:b", false], ["greenhouse:c", true]]);
    expect((await pool.query("select count(*)::int n from postings")).rows[0].n).toBe(2);
    expect((await pool.query("select count(*)::int n from runs where stage='ingest'")).rows[0].n).toBe(3);
  });

  it("disabled sources are skipped (kill switch)", async () => {
    await row("greenhouse:a");
    await pool.query("update sources set enabled = false");
    const calls: string[] = [];
    await runIngest(pool, { fetcher: async (r) => { calls.push(r.name); return ok(r.name, []); } });
    expect(calls).toEqual([]);
  });
});

describe("404 auto-disable", () => {
  const nf = (): SourceResult => ({ ...ok("g", []), ok: false, error: "Error: HTTP 404 for https://x" });
  it("disables a source after 5 consecutive 404s; a non-404 failure or a good run resets the streak", async () => {
    const r = await row("greenhouse:gone");
    for (let i = 0; i < 4; i++) await ingestSource(pool, r, { fetcher: fixed(nf()) });
    expect((await pool.query("select enabled, consecutive_404s n from sources")).rows[0]).toMatchObject({ enabled: true, n: 4 });
    await ingestSource(pool, r, { fetcher: fixed({ ...ok("g", []), ok: false, error: "HTTP 500" }) });
    expect((await pool.query("select enabled, consecutive_404s n from sources")).rows[0]).toMatchObject({ enabled: true, n: 0 });
    for (let i = 0; i < 5; i++) await ingestSource(pool, r, { fetcher: fixed(nf()) });
    expect((await pool.query("select enabled, disabled_reason from sources")).rows[0]).toMatchObject({ enabled: false, disabled_reason: "404 x5" });
    await pool.query("update sources set last_probe_at = now()");        // just probed: stays disabled this week
    expect((await runIngest(pool, { fetcher: fixed(ok("g", [post("greenhouse:gone:1")])) })).length).toBe(0);   // disabled: not ingested
  });
  it("weekly re-probe re-enables a source that answers again, and leaves a still-dead one disabled", async () => {
    const a = await row("greenhouse:back"), b = await row("greenhouse:dead");
    await pool.query("update sources set enabled=false, disabled_at=now() - interval '10 days', disabled_reason='404 x5', consecutive_404s=5");
    const f: Fetcher = async (r) => (r.name === "greenhouse:back" ? ok("g", [post("greenhouse:back:1")]) : nf());
    const out = await reprobeDisabled(pool, { fetcher: f });
    expect(out.sort((x, y) => x.source.localeCompare(y.source))).toEqual([{ source: "greenhouse:back", reenabled: true }, { source: "greenhouse:dead", reenabled: false }]);
    expect((await pool.query("select name, enabled from sources order by name")).rows).toEqual([{ name: "greenhouse:back", enabled: true }, { name: "greenhouse:dead", enabled: false }]);
    expect(await reprobeDisabled(pool, { fetcher: f })).toEqual([]);          // probed just now: not again for a week
    void a; void b;
  });
});

describe("rate limiting (429)", () => {
  const limited = (): Fetcher => async () => ({ key: "k", ok: false, error: "HttpError: HTTP 429 for https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/x/jobs", scanned: 0, postings: [], openIds: null, allowZero: false, warnings: [] });
  it("a 429'd source closes nothing and does not count toward a failing streak", async () => {
    const r = await row("workday:acme", "workday");
    await ingestSource(pool, r, { fetcher: fixed(ok("w", [post("workday:acme:1"), post("workday:acme:2")])) });
    for (let i = 0; i < 4; i++) expect((await ingestSource(pool, r, { fetcher: limited() })).ok).toBe(false);
    expect(await open(r.id)).toEqual(["workday:acme:1", "workday:acme:2"]);                          // nothing closed
    const src = (await pool.query("select consecutive_zero_runs z, last_error e from sources where id=$1", [r.id])).rows[0];
    expect(src.z).toBe(0);                                                                           // never "failing for 3+ runs"
    expect(src.e).toMatch(/429/);
    // a real failure still counts
    await ingestSource(pool, r, { fetcher: async () => ({ key: "k", ok: false, error: "HttpError: HTTP 500 for https://x", scanned: 0, postings: [], openIds: null, allowZero: false, warnings: [] }) });
    expect((await pool.query("select consecutive_zero_runs z from sources where id=$1", [r.id])).rows[0].z).toBe(1);
  });
  it("rate-limited sources get one sequential retry pass after a pause", async () => {
    const r = await row("workday:acme", "workday");
    let calls = 0; const sleeps: number[] = [];
    const fetcher: Fetcher = async () => (++calls === 1 ? limited()({} as never, {} as never) : ok("w", [post("workday:acme:1")]));
    const stats = await runIngest(pool, { fetcher, rateLimitRetryMs: 5000, sleep: async (ms) => void sleeps.push(ms) });
    expect(calls).toBe(2);
    expect(sleeps).toEqual([5000]);
    expect(stats[0]).toMatchObject({ ok: true, inserted: 1 });
    expect(await open(r.id)).toEqual(["workday:acme:1"]);
  });
});

describe("incremental paged ingest + weekly full sweep", () => {
  const MON = new Date("2026-11-30T13:00:00Z"), SUN = new Date("2026-12-06T13:00:00Z");
  const seen: { incremental?: boolean; knownIds?: number }[] = [];
  const spy = (r: SourceResult): Fetcher => async (_row, ctx) => { seen.push({ incremental: ctx.incremental, knownIds: ctx.knownIds?.size }); return r; };
  beforeEach(() => { seen.length = 0; });

  it("a paged board runs incrementally on a weekday once it has had a full sweep: nothing closes, last_ok_at moves, the sweep date does not", async () => {
    const r = await row("workday:a", "workday");
    await ingestSource(pool, r, { now: SUN, fetcher: spy(ok("workday:a", [post("workday:a:1"), post("workday:a:2")])) });     // first run: full
    expect(seen[0]!.incremental).toBe(false);
    const swept = (await pool.query("select last_full_sweep_at from sources where id=$1", [r.id])).rows[0].last_full_sweep_at;
    expect(swept).not.toBeNull();
    const r2 = (await pool.query<SourceRow>("select id, name, type, config, consecutive_zero_runs, enabled, last_full_sweep_at from sources where id=$1", [r.id])).rows[0]!;
    const st = await ingestSource(pool, r2, { now: MON, fetcher: spy(ok("workday:a", [post("workday:a:3")])) });          // the fetcher even claims a complete set
    expect(seen[1]).toEqual({ incremental: true, knownIds: 2 });
    expect(st).toMatchObject({ mode: "incremental", inserted: 1, closed: 0 });
    expect(await open(r.id)).toEqual(["workday:a:1", "workday:a:2", "workday:a:3"]);
    const after = (await pool.query("select last_full_sweep_at, last_ok_at from sources where id=$1", [r.id])).rows[0];
    expect(after.last_full_sweep_at).toEqual(swept);
    expect(after.last_ok_at).not.toBeNull();
  });
  it("Sunday (ET) is a full sweep and closes from a complete listing; greenhouse is always full", async () => {
    const r = await row("workday:a", "workday");
    await pool.query("update sources set last_full_sweep_at = now() where id=$1", [r.id]);
    const r2 = (await pool.query<SourceRow>("select id, name, type, config, consecutive_zero_runs, enabled, last_full_sweep_at from sources where id=$1", [r.id])).rows[0]!;
    await ingestSource(pool, r2, { now: MON, fetcher: spy(ok("workday:a", [post("workday:a:1"), post("workday:a:2")])) });
    const st = await ingestSource(pool, r2, { now: SUN, fetcher: spy(ok("workday:a", [post("workday:a:1")])) });
    expect(st).toMatchObject({ mode: "full", closed: 1 });
    expect(await open(r.id)).toEqual(["workday:a:1"]);
    const g = await row("greenhouse:g");
    await ingestSource(pool, g, { now: MON, fetcher: spy(ok("greenhouse:g", [post("greenhouse:g:1")])) });
    expect(seen.at(-1)!.incremental).toBe(false);
  });
  it("catch-up: a paged board whose last full sweep is 14+ days old sweeps fully on a weekday", async () => {
    const { wantsFullSweep } = await import("../src/ingest.js");
    expect(wantsFullSweep({ type: "workday", last_full_sweep_at: new Date("2026-11-20T00:00:00Z") }, MON)).toBe(false);
    expect(wantsFullSweep({ type: "workday", last_full_sweep_at: new Date("2026-11-15T00:00:00Z") }, MON)).toBe(true);
    expect(wantsFullSweep({ type: "workday", last_full_sweep_at: null }, MON)).toBe(true);
    expect(wantsFullSweep({ type: "workday", last_full_sweep_at: new Date() }, new Date("2026-12-07T02:00:00Z"))).toBe(true);    // Sun 21:00 ET
    expect(wantsFullSweep({ type: "workday", last_full_sweep_at: new Date() }, new Date("2026-12-07T06:00:00Z"))).toBe(false);   // Mon 01:00 ET
  });
});
