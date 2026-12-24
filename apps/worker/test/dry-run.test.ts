/**
 * Every --dry-run is read-only: no model call, nothing written. The real command line is run against a throwaway database;
 * a dry run that writes changes a table (first pass) or hits a read-only refusal (second pass), and fails here.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkArgs, DRY_RUN_COMMANDS } from "../src/args.js";
import { ingestSource, type SourceRow } from "../src/ingest.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>, model: Server, modelUrl = "", dbUrl = "";
const modelCalls: string[] = [];

const facts = { seniority: "analyst", employment_type: "full_time", yoe_min: 1, yoe_max: 3, pay_min: null, pay_max: null, pay_period: null, locations: [{ city: "Springfield", state: "IL", country: "US" }], workplace: "hybrid", remote_scope: null, start_date: null, function_tags: ["planning"], requirements: [] };
const config = { hard: { locations: [], location_mode: "anywhere", workplace_allowed: ["onsite", "hybrid", "remote"], employment_types: ["full_time"], seniority_excluded: [], pay_floor: null, max_yoe_required: null }, rank: { missing_required_penalty: 0.85, missing_required_floor: 0.4 }, categories: [{ name: "Planning", description: "planning roles", function_tags: ["planning"] }], category_mode: { type: "weight", weights: {} }, output: { deliver_at: "00:00", timezone: "UTC", channels: ["email"], include_search_summary: true } };

beforeAll(async () => {
  ({ pool, stop } = await startTestDb());
  dbUrl = `postgresql://postgres@/job_radar_test?host=${encodeURIComponent((pool as unknown as { options: { host: string } }).options.host)}`;
  model = createServer((req, res) => { modelCalls.push(`${req.method} ${req.url}`); res.writeHead(500).end("{}"); });
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  modelUrl = `http://127.0.0.1:${(model.address() as { port: number }).port}`;

  const id = randomUUID();
  await pool.query("insert into auth.users (id, email) values ($1,'dry@test.example')", [id]);
  await pool.query("insert into users (id, email, timezone) values ($1,'dry@test.example','UTC')", [id]);
  await pool.query("insert into profiles (user_id, resume_text) values ($1, 'Planner | Acme — Jun 2024 – Present')", [id]);
  await pool.query("insert into criteria (user_id, config) values ($1,$2)", [id, config]);
  // no enabled source is fetched (no network in tests); the disabled, failing one is what a live run would alert about
  await pool.query("insert into sources (name, type, enabled, consecutive_zero_runs) values ('greenhouse:a','greenhouse',false,5)");
  for (let i = 0; i < 4; i++) {
    await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) values ($1,1,'Acme',$2,'Springfield, IL',$3,'Plan demand.',$1)", [`greenhouse:a:${i}`, i ? "Senior Analyst" : "Demand Planner", `https://real.test/${i}`]);
    if (i < 3) await pool.query("insert into posting_extracts (posting_id, facts, model) values ($1,$2,'t')", [`greenhouse:a:${i}`, facts]);
  }
  // a verified match, so delivery has something it would send and record
  await pool.query("select upsert_match($1,'greenhouse:a:0',true,null,$2,70,1,1,'sig')", [id, JSON.stringify({ category: "Planning", fit: 70, role_summary: "s", why_fit: "w", requirements: [], flags: [] })]);
}, 60_000);
afterAll(async () => { model?.close(); await stop?.(); });

async function snapshot() {
  const tables = (await pool.query<{ t: string }>("select format('%I.%I', schemaname, tablename) t from pg_tables where schemaname in ('public','private','auth') order by 1")).rows;
  const out: Record<string, string> = {};
  for (const { t } of tables) out[t] = (await pool.query<{ h: string }>(`select count(*) || ':' || coalesce(md5(string_agg(x::text, ',' order by x::text)), '') h from ${t} x`)).rows[0]!.h;
  return out;
}

/** the real command line, with every outside service blanked (the values here win over the repo's .env) */
const cli = (args: string[]) => new Promise<{ code: number; out: string }>((resolve) => {
  const env = { ...process.env, DATABASE_URL: dbUrl, ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: modelUrl, VOYAGE_API_KEY: "", ADZUNA_APP_ID: "", ADZUNA_APP_KEY: "", SMTP_USER: "", SMTP_APP_PASSWORD: "", RESEND_API_KEY: "", GOOGLE_SERVICE_ACCOUNT_JSON: "", ALERT_TO: "", DELIVERY_REDIRECT: "" };
  execFile("node_modules/.bin/tsx", ["src/cli.ts", ...args], { cwd: new URL("..", import.meta.url).pathname, env, timeout: 60_000 }, (e, stdout, stderr) => resolve({ code: e ? Number((e as { code?: number }).code ?? 1) : 0, out: stdout + stderr }));
});

const COMMANDS = ["daily", "deliver", "extract", "extract --batch", "ingest", "reclassify-seniority"];

describe("--dry-run", () => {
  it("leaves every table as it was and never calls the model", async () => {
    for (const c of COMMANDS) {
      const before = await snapshot();
      const r = await cli([...c.split(" "), "--dry-run"]);
      expect({ c, code: r.code, out: r.code ? r.out : "" }).toEqual({ c, code: 0, out: "" });
      expect({ c, tables: await snapshot() }).toEqual({ c, tables: before });
      expect({ c, modelCalls }).toEqual({ c, modelCalls: [] });
    }
  }, 120_000);

  it("works against a database that refuses every write (delivery aside: it renders inside a transaction it rolls back)", async () => {
    await pool.query("alter database job_radar_test set default_transaction_read_only = on");
    try {
      for (const c of COMMANDS.filter((x) => x !== "deliver")) {
        const r = await cli([...c.split(" "), "--dry-run"]);
        expect({ c, refused: /read-only transaction/.test(r.out), code: r.code }).toEqual({ c, refused: false, code: 0 });
      }
    } finally {
      await pool.query("set default_transaction_read_only = off; alter database job_radar_test reset default_transaction_read_only");
    }
  }, 120_000);

  it("a source dry run counts what it would add and close, by reading only", async () => {
    const row = (await pool.query<SourceRow>("select id, name, type, config, consecutive_zero_runs, enabled from sources limit 1")).rows[0]!;
    const before = await snapshot();
    const post = (id: string) => ({ id, company: "New Co", title: "Buyer", location: "Springfield, IL", url: `https://real.test/${id}`, description: "d", posted: null, viaAggregator: false, feedMeta: {} });
    const s = await ingestSource(pool, row, { dryRun: true, fetcher: async () => ({ key: row.name, ok: true, scanned: 2, postings: [post("greenhouse:a:0"), post("greenhouse:a:new")], openIds: ["greenhouse:a:0", "greenhouse:a:new"], allowZero: false, warnings: [] }) as never });
    expect(s).toMatchObject({ inserted: 1, seenAgain: 1, closed: 3 });
    expect(await snapshot()).toEqual(before);
  });

  it("is refused by every command that has no dry run, instead of being ignored", async () => {
    for (const c of ["seed-users", "sheet-init", "reconcile", "match", "first-matches", "create-invite", "reset-delivery"]) expect(checkArgs([c, "--dry-run"])).not.toEqual([]);
    for (const c of DRY_RUN_COMMANDS) expect(checkArgs([c, "--dry-run"])).toEqual([]);
    const before = await snapshot();
    expect((await cli(["reconcile", "--dry-run"])).code).toBe(2);
    expect(await snapshot()).toEqual(before);
  });
});
