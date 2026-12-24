/** Invite-only sign-up, the user cap, half-set-up accounts and a new user's first matches (migration 0025). */
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkArgs } from "../src/args.js";
import { runDaily } from "../src/daily.js";
import { deliverDue } from "../src/deliver.js";
import { runFirstMatches } from "../src/first-matches.js";
import { createInvite, sendInvite, userCap } from "../src/invite.js";
import type { OutgoingEmail } from "../src/mailer.js";
import type { Verifier } from "../src/pipeline.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>;
beforeAll(async () => ({ pool, stop } = await startTestDb()), 60_000);
afterAll(async () => stop?.());

const sent: OutgoingEmail[] = [], alerts: string[] = [];
const deliver = () => ({ mailer: { async send(m: OutgoingEmail) { sent.push(m); return { id: `m${sent.length}` }; } }, alert: async (s: string) => void alerts.push(s), now: new Date("2026-03-10T07:00:00Z"), from: "r@test.example", unsubBase: "https://x.example/unsubscribe", unsubSecret: "s", resolveUrl: async () => null, checkLink: async () => true });

/** run as a signed-in user would through the Data API: role `authenticated` with their id as the token subject */
async function as<T extends pg.QueryResultRow>(user: string, sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [user]);
    await c.query("set local role authenticated");
    const r = await c.query<T>(sql, params);
    await c.query("commit");
    return r.rows;
  } catch (e) { await c.query("rollback"); throw e; }
  finally { c.release(); }
}
const authUser = async (email: string) => { const id = randomUUID(); await pool.query("insert into auth.users (id, email) values ($1,$2)", [id, email]); return id; };
const hook = async (email: string, invite?: string) => (await pool.query("select hook_before_user_created($1) r", [JSON.stringify({ user: { email, user_metadata: invite ? { invite } : {} } })])).rows[0].r as { error?: { message: string } };
const redeem = async (user: string, tz = "America/Chicago") => (await as<{ r: string }>(user, "select web_redeem_invite($1) r", [tz]))[0]!.r;
const code = (link: string) => new URL(link).searchParams.get("code")!;

describe("invites", () => {
  it("only the invited address with its own code gets an account, once", async () => {
    const { link } = await createInvite(pool, "New@Test.example", "https://app.example");
    expect(link).toMatch(/^https:\/\/app\.example\/join\?code=[A-Za-z0-9_-]{32}$/);
    expect((await hook("new@test.example", code(link))).error).toBeUndefined();
    expect((await hook("new@test.example")).error?.message).toBe("invite_required");
    expect((await hook("new@test.example", "guess")).error?.message).toBe("invite_required");
    expect((await hook("other@test.example", code(link))).error?.message).toBe("invite_required");
    expect((await pool.query("select code_hash from invites")).rows[0].code_hash).not.toContain(code(link));

    const stranger = await authUser("stranger@test.example"), id = await authUser("new@test.example");
    expect(await redeem(stranger)).toBe("none");
    expect(await redeem(id)).toBe("ok");
    expect(await redeem(id)).toBe("member");
    expect((await pool.query("select email, timezone, plan, trusted_recipient, sheet_id from users where id=$1", [id])).rows[0]).toEqual({ email: "new@test.example", timezone: "America/Chicago", plan: "free", trusted_recipient: false, sheet_id: null });
    expect((await hook("new@test.example", code(link))).error?.message).toBe("invite_required");      // used up
    await expect(createInvite(pool, "new@test.example", "https://app.example")).rejects.toThrow(/already has an account/);
  });

  it("expires after 7 days, a newer link replaces the older, and users can't read or write invites", async () => {
    const a = await createInvite(pool, "late@test.example", "https://app.example");
    expect((a.expires.getTime() - Date.now()) / 864e5).toBeCloseTo(7, 1);
    const b = await createInvite(pool, "late@test.example", "https://app.example");
    expect((await hook("late@test.example", code(a.link))).error?.message).toBe("invite_required");
    await pool.query("update invites set expires_at = now() - interval '1 minute' where email='late@test.example'");
    expect((await hook("late@test.example", code(b.link))).error?.message).toBe("invite_required");
    const id = await authUser("late@test.example");
    expect(await redeem(id)).toBe("none");
    await expect(as(id, "select * from invites")).rejects.toThrow(/permission denied/);
    await expect(as(id, "select hook_before_user_created('{}')")).rejects.toThrow(/permission denied/);
  });

  it("stops at the user cap, which the operator can change", async () => {
    const { link } = await createInvite(pool, "capped@test.example", "https://app.example");
    const { users } = await userCap(pool);
    await userCap(pool, users);
    expect((await hook("capped@test.example", code(link))).error?.message).toBe("user_limit");
    const id = await authUser("capped@test.example");
    expect(await redeem(id)).toBe("full");
    await expect(createInvite(pool, "more@test.example", "https://app.example")).rejects.toThrow(/user limit/);
    await userCap(pool, users + 1);
    expect(await redeem(id)).toBe("ok");
    await userCap(pool, 10);
  });

  it("create-invite takes the address as a bare word; nothing else does", () => {
    expect(checkArgs(["create-invite", "a@b.co", "--url=https://app.example"])).toEqual([]);
    expect(checkArgs(["user-cap", "a@b.co"])).not.toEqual([]);
  });
});

const facts = { seniority: "analyst", employment_type: "full_time", yoe_min: 1, yoe_max: 3, pay_min: null, pay_max: null, pay_period: null, locations: [{ city: "Springfield", state: "IL", country: "US" }], workplace: "hybrid", remote_scope: null, start_date: null, function_tags: ["planning"], requirements: [{ text: "Excel", type: "required", kind: "tool" }] };
const config = { hard: { locations: [], location_mode: "anywhere", workplace_allowed: ["onsite", "hybrid", "remote"], employment_types: ["full_time"], seniority_excluded: [], pay_floor: null, max_yoe_required: null }, rank: { missing_required_penalty: 0.85, missing_required_floor: 0.4 }, categories: [{ name: "Planning", description: "planning roles", function_tags: ["planning"] }], category_mode: { type: "weight", weights: {} }, output: { deliver_at: "07:00", timezone: "America/Chicago", channels: ["email", "dashboard"], include_search_summary: true } };
let calls = 0;
const verifier: Verifier = async () => { calls++; return { out: { category: "Planning", category_fit: "core", level_fit: "match", fit: 80, role_summary: "plans things", why_fit: "w", requirements: [] }, usage: { input: 20_000, output: 0, cacheRead: 0, cacheWrite: 0 }, stopReason: "end_turn" }; };

async function newUser(email: string, o: { profile?: boolean; criteria?: boolean } = { profile: true, criteria: true }) {
  const { link } = await createInvite(pool, email, "https://app.example");
  expect(link).toBeTruthy();
  const id = await authUser(email);
  expect(await redeem(id)).toBe("ok");
  if (o.profile) await pool.query("insert into profiles (user_id, resume_text) values ($1, 'Jordan Park\nEXPERIENCE\nPlanner | Acme — Jun 2024 – Present\n• Excel forecasts')", [id]);
  if (o.criteria) await pool.query("insert into criteria (user_id, config) values ($1,$2)", [id, config]);
  return id;
}

describe("onboarding and first matches", () => {
  beforeAll(async () => {
    await pool.query("truncate jobs, runs, digests, matches, posting_extracts, postings, sources, criteria, profiles, users, invites restart identity cascade");
    await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
    for (let i = 0; i < 60; i++) {
      await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) values ($1,1,$2,'Demand Planner','Springfield, IL',$3,'Plan demand.',$1)", [`greenhouse:a:${i}`, `Co${i}`, `https://real.test/${i}`]);
      await pool.query("insert into posting_extracts (posting_id, facts, model) values ($1,$2,'t')", [`greenhouse:a:${i}`, facts]);
    }
  });

  it("half-set-up accounts are skipped by the daily run and delivery without errors or alerts", async () => {
    const none = await newUser("empty@test.example", {}), half = await newUser("half@test.example", { profile: true });
    calls = 0; alerts.length = 0; sent.length = 0;
    const report = await runDaily(pool, { alert: deliver().alert, ingest: { only: ["none"] }, extract: { system: "", prefilter: () => ({ keep: false }), extractor: async () => { throw new Error("unused"); } } as never, verifier, syncMaxVerify: 1000, batchVerifier: async () => { throw new Error("unused"); }, embedder: null });
    expect(report.match).toEqual([]);
    expect(report.failures).toEqual([]);
    expect(await deliverDue(pool, deliver())).toEqual([]);
    expect([calls, alerts.length, sent.length]).toEqual([0, 0, 0]);
    for (const id of [none, half]) await expect(as(id, "select web_queue_first_matches()")).resolves.toBeTruthy();
    expect((await pool.query("select count(*)::int n from jobs")).rows[0].n).toBe(0);      // nothing to queue until both are there
  });

  it("queues once, grades within the spend cap, sends the first digest even at night", async () => {
    const id = await newUser("ready@test.example");
    await as(id, "select web_queue_first_matches()");
    await as(id, "select web_queue_first_matches()");
    expect((await as<{ s: string }>(id, "select web_first_matches_status() s"))[0]!.s).toBe("queued");
    calls = 0; sent.length = 0;
    // each fake call costs about $0.002, so a $0.06 cap stops well before the 60 open postings
    const out = await runFirstMatches(pool, { verifier, deliver: deliver(), capUsd: 0.06 });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ ok: true, outcome: "sent" });
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(60);
    expect(out[0]!.costUsd).toBeLessThanOrEqual(0.06);
    expect(sent.map((m) => m.to)).toEqual(["ready@test.example"]);
    expect((await as<{ s: string }>(id, "select web_first_matches_status() s"))[0]!.s).toBe("done");
    expect((await as<{ n: number }>(id, "select count(*)::int n from matches where delivered_at is not null"))[0]!.n).toBeGreaterThan(0);
    expect(await runFirstMatches(pool, { verifier, deliver: deliver(), capUsd: 0.06 })).toEqual([]);
    await as(id, "select web_queue_first_matches()");      // never again for someone who has matches
    expect((await pool.query("select count(*)::int n from jobs where user_id=$1", [id])).rows[0].n).toBe(1);
  });
});

describe("the invite email", () => {
  it("goes to the invited address only, with the link and its expiry", async () => {
    const sent: { to: string; text: string; html: string }[] = [];
    await sendInvite({ send: async (m) => { sent.push(m); return { id: "m1" }; } }, { from: "Job Radar <r@x.test>", to: " New@Test.example ", link: "https://app.example/join?code=abc", expires: new Date("2027-01-03T17:00:00Z") });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("new@test.example");
    expect(sent[0]!.text).toContain("https://app.example/join?code=abc");
    expect(sent[0]!.text).toContain("expires on January 3");
    expect(sent[0]!.html).toContain('href="https://app.example/privacy"');
  });
});
