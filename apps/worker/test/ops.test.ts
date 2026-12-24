import { readFileSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dailyAlreadyCompleted, runDaily } from "../src/daily.js";
import nodemailer from "nodemailer";
import { mailerFromEnv, makeAlerter, resendMailer, smtpMailer, unsubSig, unsubUrl } from "../src/mailer.js";
import { seedUser, supabaseAuthUserId } from "../src/users.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>;
beforeAll(async () => ({ pool, stop } = await startTestDb()), 60_000);
afterAll(async () => stop?.());

describe("resend mailer", () => {
  const msg = { from: "Job Radar <r@x.test>", to: "u@x.test", subject: "s", html: "<p>h</p>", text: "t", headers: { "List-Unsubscribe": "<https://u>" } };
  it("posts the documented shape with a bearer key and returns the message id", async () => {
    let req: { url: string; init: RequestInit } | undefined;
    const f = (async (url: string, init: RequestInit) => { req = { url, init }; return new Response(JSON.stringify({ id: "re_123" }), { status: 200 }); }) as unknown as typeof fetch;
    expect(await resendMailer("re_key", f).send(msg)).toEqual({ id: "re_123" });
    expect(req!.url).toBe("https://api.resend.com/emails");
    expect((req!.init.headers as Record<string, string>).Authorization).toBe("Bearer re_key");
    const body = JSON.parse(req!.init.body as string);
    expect(body).toMatchObject({ from: msg.from, to: ["u@x.test"], subject: "s", text: "t", headers: msg.headers });
  });
  it("a non-2xx or id-less response throws (so the digest is marked failed and retried)", async () => {
    const f = (async () => new Response(JSON.stringify({ message: "domain not verified" }), { status: 403 })) as unknown as typeof fetch;
    await expect(resendMailer("k", f).send(msg)).rejects.toThrow(/403.*domain not verified/);
  });
  it("alerter never throws, even if the mailer does", async () => {
    const bad = { send: async () => { throw new Error("down"); } };
    await expect(makeAlerter(bad, { to: "me@x.test", from: "r@x.test" })("subj", "body")).resolves.toBeUndefined();
  });
});

describe("gmail smtp mailer", () => {
  const msg = { from: "Job Radar <me@example.com>", to: "me@example.com", subject: "Job Radar — Oct 27 — 10 to start", html: "<p>h</p>", text: "t", headers: { "List-Unsubscribe": "<mailto:me@example.com?subject=Unsubscribe>" } };
  it("builds a multipart message with the right headers over an injected transport and returns the message id (no network)", async () => {
    const transport = nodemailer.createTransport({ jsonTransport: true });
    const { id } = await smtpMailer({ user: "me@example.com", appPassword: "x", transport }).send(msg);
    expect(id).toBeTruthy();
    const info = await transport.sendMail({ ...msg, headers: msg.headers });
    const m = JSON.parse(info.message as string);
    expect(m).toMatchObject({ subject: msg.subject, html: "<p>h</p>", text: "t" });
    expect(m.from.address).toBe("me@example.com");
    expect(m.to[0].address).toBe("me@example.com");
    expect(JSON.stringify(m.headers)).toContain("List-Unsubscribe");
  });
  it("a transport failure propagates (digest is marked failed and retried)", async () => {
    const transport = { sendMail: async () => { throw new Error("535 bad credentials"); } } as unknown as nodemailer.Transporter;
    await expect(smtpMailer({ user: "u", appPassword: "p", transport }).send(msg)).rejects.toThrow(/535/);
  });
  it("provider flag: smtp by default (Gmail), resend when MAIL_PROVIDER=resend; unconfigured provider -> null mailer", () => {
    expect(mailerFromEnv({ SMTP_USER: "me@example.com", SMTP_APP_PASSWORD: "p" })).toMatchObject({ provider: "smtp", from: "Job Radar <me@example.com>" });
    expect(mailerFromEnv({ SMTP_USER: "me@example.com", SMTP_APP_PASSWORD: "p" }).mailer).not.toBeNull();
    expect(mailerFromEnv({}).mailer).toBeNull();
    expect(mailerFromEnv({ MAIL_PROVIDER: "resend", RESEND_API_KEY: "k", MAIL_FROM: "Radar <r@d.com>" })).toMatchObject({ provider: "resend", from: "Radar <r@d.com>" });
    expect(mailerFromEnv({ MAIL_PROVIDER: "resend" }).mailer).toBeNull();
  });
});

describe("unsubscribe link", () => {
  it("signature is stable, per-user, and matches the edge function's WebCrypto HMAC (same algorithm, hex, 32 chars)", async () => {
    const uid = "11111111-2222-3333-4444-555555555555";
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", enc.encode("sekret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const edge = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(uid)))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
    expect(unsubSig("sekret", uid)).toBe(edge);
    expect(unsubSig("sekret", uid)).not.toBe(unsubSig("sekret", "11111111-2222-3333-4444-555555555556"));
    expect(unsubUrl("https://x.supabase.co/functions/v1/unsubscribe", "sekret", uid)).toBe(`https://x.supabase.co/functions/v1/unsubscribe?u=${uid}&t=${edge}`);
  });
});

describe("supabase auth user", () => {
  it("creates via the admin API, falls back to lookup if it already exists", async () => {
    const calls: string[] = [];
    const created = (async (url: string, init?: RequestInit) => { calls.push(`${init?.method ?? "GET"} ${url}`); return new Response(JSON.stringify({ id: "uid-1" }), { status: 200 }); }) as unknown as typeof fetch;
    expect(await supabaseAuthUserId("https://p.supabase.co", "svc", "a@x.test", created)).toBe("uid-1");
    const exists = (async (url: string, init?: RequestInit) => init?.method === "POST" ? new Response("{}", { status: 422 }) : new Response(JSON.stringify({ users: [{ id: "uid-2", email: "A@x.test" }] }), { status: 200 })) as unknown as typeof fetch;
    expect(await supabaseAuthUserId("https://p.supabase.co", "svc", "a@x.test", exists)).toBe("uid-2");
  });
  it("new sb_secret_ keys are sent in apikey only; legacy JWT keys also in Authorization", async () => {
    const seen: Record<string, string>[] = [];
    const f = (async (_u: string, init?: RequestInit) => { seen.push(init!.headers as Record<string, string>); return new Response(JSON.stringify({ id: "u" }), { status: 200 }); }) as unknown as typeof fetch;
    await supabaseAuthUserId("https://p.supabase.co", "sb_secret_abc", "a@x.test", f);
    await supabaseAuthUserId("https://p.supabase.co", "eyJhbGciOi.jwt", "a@x.test", f);
    expect(seen[0]).toMatchObject({ apikey: "sb_secret_abc" });
    expect(seen[0]!.Authorization).toBeUndefined();
    expect(seen[1]!.Authorization).toBe("Bearer eyJhbGciOi.jwt");
  });
  it("seedUser with an auth id uses it as users.id and does not insert into auth.users itself", async () => {
    const crit = JSON.parse(readFileSync(new URL("../../../data/fixtures/engine_criteria.json", import.meta.url), "utf8"));
    await pool.query("truncate criteria, profiles, users cascade");
    await pool.query("insert into auth.users (id, email) values ('99999999-9999-9999-9999-999999999999','h@x.test') on conflict do nothing");   // what Supabase Auth would already have
    const id = await seedUser(pool, { email: "h@x.test", timezone: "UTC", plan: "free", resumeText: "r", parsedProfile: {}, criteria: crit, authId: "99999999-9999-9999-9999-999999999999", sheetId: "sheetX" });
    expect(id).toBe("99999999-9999-9999-9999-999999999999");
    expect((await pool.query("select count(*)::int n from auth.users where id=$1", [id])).rows[0].n).toBe(1);
    expect((await pool.query("select sheet_id from users where id=$1", [id])).rows[0].sheet_id).toBe("sheetX");
  });
});

describe("runDaily stage isolation", () => {
  beforeEach(async () => { await pool.query("truncate runs, matches, posting_extracts, postings, sources, criteria, profiles, users restart identity cascade"); });
  it("a failed stage is alerted and recorded; later stages and other users still run", async () => {
    const crit = JSON.parse(readFileSync(new URL("../../../data/fixtures/engine_criteria.json", import.meta.url), "utf8"));
    for (const e of ["a@x.test", "b@x.test"]) await seedUser(pool, { email: e, timezone: "UTC", plan: "free", resumeText: "r", parsedProfile: {}, criteria: crit });
    await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
    await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) values ('greenhouse:a:1',1,'Acme','Credit Analyst','Dallas, TX','https://x.test/1','d','k')");   // pending extraction
    const alerts: string[] = [];
    const report = await runDaily(pool, {
      alert: async (s, b) => void alerts.push(`${s}: ${b}`),
      ingest: { fetcher: async (r) => ({ key: r.name, ok: true, scanned: 1, postings: [], openIds: null, allowZero: false, warnings: [] }) },
      extract: { batchApi: { async create() { throw new Error("batch API down"); }, async status() { return { done: true, counts: {} }; }, async *results() {} }, system: "SYS" },
      batchVerifier: async () => [], embedder: null,
    });
    expect(report.failures.map((f) => f.stage)).toEqual(["extract"]);
    expect(alerts[0]).toMatch(/stage failed: extract.*batch API down/s);
    expect(report.match.map((m) => [m.email, m.ok])).toEqual([["a@x.test", true], ["b@x.test", true]]);       // matching still ran for both users
  });
  it("sources failing 3+ runs are alerted after ingest", async () => {
    await pool.query("insert into sources (name, type, consecutive_zero_runs, last_error) values ('greenhouse:dead','greenhouse',3,'HTTP 404')");
    const alerts: string[] = [];
    await runDaily(pool, {
      alert: async (s, b) => void alerts.push(`${s}: ${b}`),
      ingest: { only: ["greenhouse:dead"], fetcher: async (r) => ({ key: r.name, ok: false, error: "HTTP 404", scanned: 0, postings: [], openIds: null, allowZero: false, warnings: [] }) },
      extract: { batchApi: { async create() { return { id: "b" }; }, async status() { return { done: true, counts: {} }; }, async *results() {} }, system: "SYS" },
      batchVerifier: async () => [], embedder: null,
    });
    expect(alerts.some((a) => /source\(s\) failing for 3\+ runs.*greenhouse:dead.*HTTP 404/s.test(a))).toBe(true);
  });
});

describe("daily backlog carry-over, burst alert, backup-cron check", () => {
  beforeEach(async () => { await pool.query("truncate runs, matches, posting_extracts, postings, sources, criteria, profiles, users restart identity cascade"); });
  const noopBatch = { async create() { return { id: "b" }; }, async status() { return { done: true, counts: {} }; }, async *results() {} };
  const deps = (alerts: string[], inserted = 0) => ({
    alert: async (s: string, b: string) => void alerts.push(`${s}: ${b}`),
    ingest: { only: ["greenhouse:a"], fetcher: async (r: { name: string }) => ({ key: r.name, ok: true, scanned: inserted, postings: Array.from({ length: inserted }, (_, i) => ({ id: `greenhouse:a:n${i}`, company: "Acme", title: `Role ${i}`, location: "Dallas, TX", url: `https://x.test/n${i}`, posted: null, description: "d", viaAggregator: false, feedMeta: {} })), openIds: null, allowZero: false, warnings: [] }) },
    extract: { batchApi: noopBatch, system: "SYS" },
    batchVerifier: async () => [], embedder: null,
  });
  it("a pending backlog above the safety limit is not a stage failure; the daily row records ok", async () => {
    await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
    await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) select 'greenhouse:a:'||g,1,'Acme','Analyst '||g,'Dallas, TX','https://x.test/'||g,'d','k'||g from generate_series(1,2105) g");
    const alerts: string[] = [];
    const report = await runDaily(pool, deps(alerts));
    expect(report.failures).toEqual([]);
    expect(report.extract?.carriedOver).toBe(105);
    expect(alerts.filter((a) => /stage failed/.test(a))).toEqual([]);
    expect(await dailyAlreadyCompleted(pool)).toBe(true);
  });
  it("alerts only when one run's new postings exceed 2x the 7-day average (and a floor)", async () => {
    await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
    for (let i = 0; i < 3; i++) await pool.query("insert into runs (stage, stats, finished_at) values ('daily', $1, now())", [{ ok: true, inserted: 150 }]);
    const quiet: string[] = [];
    await runDaily(pool, deps(quiet, 250));                 // 250 < 2 x 150 + ... = 300: no alert
    expect(quiet.filter((a) => /burst/.test(a))).toEqual([]);
    const loud: string[] = [];
    await runDaily(pool, deps(loud, 700));
    expect(loud.filter((a) => /burst/.test(a))).toHaveLength(1);
  });
  it("backup cron check: skips once a run completed, ok or not; yesterday's run doesn't count", async () => {
    expect(await dailyAlreadyCompleted(pool)).toBe(false);
    await pool.query("insert into runs (stage, stats, started_at, finished_at) values ('daily', '{\"ok\":true}', now() - interval '25 hours', now())");
    expect(await dailyAlreadyCompleted(pool)).toBe(false);
    await pool.query("insert into runs (stage, stats, finished_at) values ('daily', '{\"ok\":false}', now())");
    expect(await dailyAlreadyCompleted(pool)).toBe(true);
  });
});

describe("mail settings passed by a workflow", () => {
  it("an unset repository variable arrives as an empty string and still gets the default sender", async () => {
    expect(mailerFromEnv({ SMTP_USER: "r@x.test", SMTP_APP_PASSWORD: "p", MAIL_FROM: "" }).from).toBe("Job Radar <r@x.test>");
    expect(mailerFromEnv({ MAIL_PROVIDER: "resend", MAIL_FROM: "" }).from).toBe("Job Radar <radar@localhost>");
  });
});
