/** A status or note a user set must still be there after the pipeline verifies the same jobs again. */
import { mkdtempSync, readFileSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { dryRunUser, type Verifier } from "../src/pipeline.js";
import { seedUser } from "../src/users.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>;
beforeAll(async () => ({ pool, stop } = await startTestDb()), 60_000);
afterAll(async () => stop?.());

it("status and notes survive a re-verification of the same match", async () => {
  await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
  const facts = { seniority: "analyst", employment_type: "full_time", yoe_min: 1, yoe_max: null, pay_min: null, pay_max: null, pay_period: null,
    locations: [{ city: "Dallas", state: "TX", country: "US" }], workplace: "onsite", remote_scope: null, start_date: null, function_tags: ["demand_planning"], requirements: [] };
  await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) values ('greenhouse:a:0',1,'Acme','Demand Planner','Dallas, TX','https://jobs.example.test/0','desc','k0')");
  await pool.query("insert into posting_extracts (posting_id, facts, model) values ('greenhouse:a:0',$1,'test')", [facts]);
  const criteria = JSON.parse(readFileSync(new URL("../../../data/fixtures/engine_criteria.json", import.meta.url), "utf8"));
  await seedUser(pool, { email: "u@example.test", timezone: "UTC", plan: "free", resumeText: "line one\nline two", parsedProfile: {}, criteria });

  let fit = 60;
  const verifier: Verifier = async () => ({ out: { category: "Supply Chain Planning", category_fit: "core", level_fit: "match", fit: fit, role_summary: "s", why_fit: "w", requirements: [] },
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, stopReason: "end_turn" });
  const run = () => dryRunUser(pool, "u@example.test", { verifier, embedder: null, live: true, outRoot: mkdtempSync("/tmp/jrout."), label: "t" });
  const match = async () => (await pool.query("select status, notes, profile_version, (verify_result->>'fit')::int as fit from matches")).rows;

  await run();
  expect(await match()).toMatchObject([{ status: "new", notes: null, fit: 60 }]);

  await pool.query("update matches set status='applied', notes='sent the resume'");
  await pool.query("update profiles set resume_text = resume_text || E'\nline three'");      // bumps the version: verify again
  fit = 90;
  await run();
  const [after, ...rest] = await match();
  expect(rest).toEqual([]);
  expect(after).toMatchObject({ status: "applied", notes: "sent the resume", fit: 90, profile_version: 2 });
});
