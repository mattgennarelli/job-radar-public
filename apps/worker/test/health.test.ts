import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { sourceHealth, type DailyReport } from "../src/daily.js";
import type { IngestStats } from "../src/ingest.js";
import { seedUser } from "../src/users.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>, userId = "";
beforeAll(async () => ({ pool, stop } = await startTestDb()), 60_000);
afterAll(async () => stop?.());
beforeEach(async () => {
  await pool.query("truncate runs, digests, matches, posting_extracts, postings, sources, criteria, profiles, users, alerts_sent restart identity cascade");
  userId = await seedUser(pool, { email: "u@test.example", timezone: "America/Chicago", plan: "free", resumeText: "r", parsedProfile: {}, criteria: JSON.parse(readFileSync(new URL("../../../data/fixtures/engine_criteria.json", import.meta.url), "utf8")) });
  await pool.query("update users set status='active'");
  for (let i = 1; i <= 20; i++) await pool.query("insert into sources (name, type, last_ok_at, created_at) values ($1,'greenhouse', now(), now() - interval '30 days')", [`greenhouse:s${i}`]);
});
const st = (name: string, ok = true): IngestStats => ({ source: name, ok, zeroRun: false, scanned: 1, inserted: 0, seenAgain: 1, closed: 0, aggregatorDupes: 0, warnings: [], ...(ok ? {} : { error: "HTTP 429" }) });
const all = (failed: string[] = []) => Array.from({ length: 20 }, (_, i) => st(`greenhouse:s${i + 1}`, !failed.includes(`greenhouse:s${i + 1}`)));
const run = async (stats: IngestStats[]) => { const report: DailyReport = { match: [], failures: [] }; const alerts: string[] = []; const r = await sourceHealth(pool, report, async (s, b) => void alerts.push(`${s}\n${b}`), stats); return { report, alerts, r }; };

describe("source health after ingest", () => {
  it("sources not refreshed for 48h+ -> one alert per day listing them", async () => {
    await pool.query("update sources set last_ok_at = now() - interval '6 days', last_error='HTTP 429 for https://contoso...' where name='greenhouse:s3'");
    await pool.query("update sources set last_ok_at = now() - interval '47 hours' where name='greenhouse:s4'");
    const a = await run(all());
    expect(a.r.stale).toEqual(["greenhouse:s3"]);
    expect(a.alerts).toHaveLength(1);
    expect(a.alerts[0]).toMatch(/1 source\(s\) not refreshed in 48h\+[\s\S]*greenhouse:s3: last OK 144h ago \(HTTP 429/);
    expect((await run(all())).alerts).toHaveLength(0);                                   // once per ET day
  });
  it("not-ok when more than 10% of sources fail; 2 of 20 (10%) without matches is ok", async () => {
    const few = await run(all(["greenhouse:s1", "greenhouse:s2"]));
    expect(few.report.failures).toEqual([]);
    expect(few.alerts[0]).toMatch(/2 source\(s\) failed; the run continued[\s\S]*greenhouse:s1: HTTP 429/);
    const bad = await run(all(["greenhouse:s1", "greenhouse:s2", "greenhouse:s3"]));
    expect(bad.report.failures[0]).toMatchObject({ stage: "ingest-sources", error: expect.stringMatching(/^3 of 20 sources failed \(15\.0%\)$/) });
  });
  it("a source already stale (known blocked) alerts but does not mark the run not-ok", async () => {
    await pool.query("update sources set last_ok_at = now() - interval '3 days' where name in ('greenhouse:s1','greenhouse:s2','greenhouse:s3')");
    const r = await run(all(["greenhouse:s1", "greenhouse:s2", "greenhouse:s3"]));
    expect(r.alerts).toHaveLength(1);
    expect(r.report.failures).toEqual([]);
  });
  it("a failed source with postings a user can still be shown alerts, and the run stays ok", async () => {
    await pool.query("insert into postings (id, source_id, company, title, url, dedupe_key) values ('greenhouse:s5:1', 5, 'Co', 'T', 'https://x/1', 'k1')");
    await pool.query("insert into matches (user_id, posting_id, status, filter_pass) values ($1, 'greenhouse:s5:1', 'new', true)", [userId]);
    const r = await run(all(["greenhouse:s5"]));
    expect(r.report.failures).toEqual([]);
    expect(r.alerts[0]).toMatch(/1 of 20 sources failed \(5\.0%\); with active matches: greenhouse:s5/);
  });
});
