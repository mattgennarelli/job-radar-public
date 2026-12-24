import { readFileSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CriteriaConfig, verifySignature } from "@job-radar/core";
import { deliverDue } from "../src/deliver.js";
import { unsubSig, type Mailer, type OutgoingEmail } from "../src/mailer.js";
import { previewSheetSync } from "../src/sheet-preview.js";
import { D, DETAILS, J, JOBS, makeSheetSync, STATUS_CHOICES, type SheetsApi } from "../src/sheet.js";
import { seedUser } from "../src/users.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>;
beforeAll(async () => ({ pool, stop } = await startTestDb()), 60_000);
afterAll(async () => stop?.());

const seedFile = (f: string) => readFileSync(new URL(`../../../data/fixtures/${f}`, import.meta.url), "utf8");
let userId = "";
const sent: OutgoingEmail[] = [];
let failNext = false;
const mailer: Mailer = { async send(m) { if (failNext) { failNext = false; throw new Error("resend 500"); } sent.push(m); return { id: `msg-${sent.length}` }; } };
const alerts: string[] = [];
const deps = (now: string, extra: object = {}) => ({ mailer, alert: async (s: string, b: string) => void alerts.push(`${s}: ${b}`), now: new Date(now), from: "Job Radar <radar@test.example>", unsubBase: "https://x.supabase.co/functions/v1/unsubscribe", unsubSecret: "sekret", contactName: "the anywhere user", ...extra });
const D1 = "2026-10-25T13:00:00Z", D2 = "2026-10-26T13:00:00Z", D3 = "2026-10-27T13:00:00Z";    // 08:00 CDT each day (deliver_at 07:00 America/Chicago)

const vr = (category: string, fit = 70, summary = "does things") => ({ category, fit, role_summary: summary, why_fit: "fits", requirements: [{ text: "BS Logistics", type: "required", kind: "degree", status: "met", cited: [{ id: 5, text: "BS Logistics" }], note: "" }], flags: [] });
const facts = { seniority: "analyst", employment_type: "full_time", yoe_min: null, yoe_max: null, pay_min: 100000, pay_max: 120000, pay_period: "year", locations: [{ city: "Dallas", state: "TX", country: "US" }], workplace: "onsite", remote_scope: null, start_date: null, function_tags: ["demand_planning"], requirements: [] };
async function addMatch(i: number, o: { category?: string; score?: number; status?: string; closed?: boolean; title?: string; city?: [string, string]; company?: string; summary?: string } = {}) {
  const id = `greenhouse:a:${i}`;
  await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key, closed_at) values ($1,1,$2,$3,'Dallas, TX',$4,'d',$1,$5) on conflict do nothing", [id, o.company ?? `Co${i}`, o.title ?? `Role ${i}`, `https://real.test/${i}`, o.closed ? new Date() : null]);
  await pool.query("insert into posting_extracts (posting_id, facts, model) values ($1,$2,'t') on conflict do nothing", [id, o.city ? { ...facts, locations: [{ city: o.city[0], state: o.city[1], country: "US" }, { city: "Dallas", state: "TX", country: "US" }] } : facts]);   // city variants are also in Dallas, so the user's hard location filter passes
  const v = await pool.query<{ pv: number; cv: number; config: unknown }>("select p.version pv, c.version cv, c.config from profiles p join criteria c using (user_id) where p.user_id=$1", [userId]);
  const sig = verifySignature(v.rows[0]!.pv, CriteriaConfig.parse(v.rows[0]!.config).categories);       // as the live pipeline stamps it
  await pool.query("select upsert_match($1,$2,true,null,$3,$4,$5,$6,$7)", [userId, id, JSON.stringify(vr(o.category ?? "Supply Chain Planning", o.score ?? 70, o.summary)), o.score ?? 70, v.rows[0]!.pv, v.rows[0]!.cv, sig]);
  if (o.status) await pool.query("update matches set status=$3 where user_id=$1 and posting_id=$2", [userId, id, o.status]);
}

/** these tests pin the legacy (multiplicative) scoring; tiered ranking is the default and is covered in the ranking tests */
const legacy = (c: any) => ({ ...c, hard: { ...c.hard, yoe_gap_cut: null }, output: { ...c.output, min_score: 45 }, rank: { ...c.rank, scoring: null, tiering: null } });   // pre-stage-1 ranking: these tests are about the older scoring, delivery and the Sheet, not the experience-gap cut
beforeEach(async () => {
  sent.length = 0; alerts.length = 0; failNext = false;
  await pool.query("truncate runs, digests, matches, posting_extracts, postings, sources, criteria, profiles, users restart identity cascade");
  await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
  userId = await seedUser(pool, { email: "u@test.example", timezone: "America/Chicago", plan: "free", resumeText: "l1\nl2\nl3\nl4\nBS Logistics", parsedProfile: {}, criteria: legacy(JSON.parse(seedFile("../fixtures/engine_criteria.json"))) });
});

describe("deliverDue", () => {
  it("not due before deliver_at local; due after; exactly one digest per local day", async () => {
    await addMatch(1);
    expect((await deliverDue(pool, deps("2026-10-25T11:00:00Z")))[0]!.outcome).toBe("not_due");       // 06:00 CDT
    expect(sent).toHaveLength(0);
    expect((await deliverDue(pool, deps(D1)))[0]!.outcome).toBe("sent");
    expect((await deliverDue(pool, deps("2026-10-25T20:00:00Z")))[0]!.outcome).toBe("already_done");  // a later hourly run the same day
    expect(sent).toHaveLength(1);
  });

  it("no https unsubscribe endpoint: held for everyone but the operator (one alert); one-click headers + privacy note when set", async () => {
    await addMatch(1);
    const noUnsub = { unsubBase: null, unsubSecret: undefined };
    expect((await deliverDue(pool, deps(D1, { ...noUnsub, unsubMailto: "ops@test.example" })))[0]!.outcome).toBe("no_unsubscribe");
    expect((await deliverDue(pool, deps(D1, { ...noUnsub, unsubMailto: "ops@test.example" })))[0]!.outcome).toBe("no_unsubscribe");
    expect(sent).toHaveLength(0);
    expect(alerts.filter((a) => /no unsubscribe endpoint/i.test(a))).toHaveLength(1);
    expect((await deliverDue(pool, deps(D1, { ...noUnsub, unsubMailto: "U+test@test.example" })))[0]!.outcome).toBe("sent");      // the operator's own mailbox (+tag ignored) may use the mailto
    sent.length = 0;
    await pool.query("truncate digests");
    await deliverDue(pool, deps(D1, { unsubBase: "https://x.supabase.co/functions/v1/unsubscribe" }));
    expect(sent[0]!.headers!["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(sent[0]!.headers!["List-Unsubscribe"]).toMatch(/^<https:\/\/x\.supabase\.co\/functions\/v1\/unsubscribe\?u=/);
    expect(sent[0]!.text).toContain("Reply to this email and everything is deleted");
    expect(sent[0]!.html).toContain("https://x.supabase.co/functions/v1/privacy");
  });

  it("a user's city includes its metro: an Plano posting is delivered to a Dallas user", async () => {
    await addMatch(1, { company: "SuburbCo" });
    await pool.query("update posting_extracts set facts = jsonb_set(facts, '{locations}', '[{\"city\":\"Plano\",\"state\":\"TX\",\"country\":\"US\"}]') where posting_id='greenhouse:a:1'");
    expect((await deliverDue(pool, deps(D1)))[0]).toMatchObject({ outcome: "sent", newCount: 1 });
    expect(sent[0]!.text).toContain("SuburbCo");
  });

  it("a match whose category is not in the user's current criteria is never delivered (digest) or listed (Sheet)", async () => {
    await addMatch(1, { company: "CurrentCo" }); await addMatch(2, { company: "RetiredCo", category: "Climate Product / Full-Stack Engineer" });
    await pool.query("update users set sheet_id='sheet1'");
    const { tabs, api } = fakeSheets();
    await deliverDue(pool, deps(D1, { sheet: makeSheetSync(api) }));
    expect(sent[0]!.text).toContain("CurrentCo");
    expect(sent[0]!.text).not.toContain("RetiredCo");
    expect(tabs[JOBS]!.rows).toHaveLength(1);
  });

  it("a repost of a delivered job (new id, old one closed) is never New again: still-open at most, original posted date, gone once marked", async () => {
    await addMatch(1, { company: "silnahealth.com", title: "Field Deployment Analyst" });
    await pool.query("update postings set posted='2026-10-01T00:00:00Z' where id='greenhouse:a:1'");
    await deliverDue(pool, deps(D1));
    await pool.query("update postings set closed_at=now() where id='greenhouse:a:1'");
    await addMatch(2, { company: "Silna Health", title: "Field Deployment Analyst" });
    await pool.query("update postings set posted='2026-10-26T00:00:00Z' where id='greenhouse:a:2'");
    sent.length = 0;
    expect((await deliverDue(pool, deps(D2)))[0]).toMatchObject({ outcome: "sent", newCount: 0, stillOpenCount: 1 });
    expect(sent[0]!.text).toContain("https://real.test/2");
    expect(sent[0]!.text).toContain(`posted ${Math.floor((Date.now() - Date.parse("2026-10-01T00:00:00Z")) / 864e5)}d ago`);          // Oct 1, not the repost's Oct 26
    await pool.query("update matches set status='applied' where posting_id='greenhouse:a:1'");
    sent.length = 0;
    expect((await deliverDue(pool, deps(D3)))[0]).toMatchObject({ outcome: "sent", newCount: 0, stillOpenCount: 0 });
  });

  it("a source not refreshed for 7+ days: its jobs leave New and Still open until it refreshes, and the Sheet says Unverified", async () => {
    await addMatch(1, { company: "BlockedCo" });
    await pool.query("update users set sheet_id='sheet1'");
    const { tabs, api } = fakeSheets();
    await deliverDue(pool, deps(D1, { sheet: makeSheetSync(api) }));
    await addMatch(2, { company: "BlockedCo2" });
    await pool.query("update sources set created_at = '2026-10-01', last_ok_at = '2026-10-18T00:00:00Z'");
    sent.length = 0;
    expect((await deliverDue(pool, deps(D2, { sheet: makeSheetSync(api) })))[0]).toMatchObject({ outcome: "sent", newCount: 0, stillOpenCount: 0 });
    await makeSheetSync(api).sync(pool, userId);      // the Sheet sync reads the real clock: Oct 18 is long past
    expect(tabs[JOBS]!.rows[0]![J.open]).toBe("Unverified");
    await pool.query("update sources set last_ok_at = '2026-10-27T00:00:00Z'");
    sent.length = 0;
    expect((await deliverDue(pool, deps(D3)))[0]).toMatchObject({ newCount: 1, stillOpenCount: 1 });
  });

  it("footer: a user with a sheet_id gets an 'Open your tracker' link to it; without one there is no tracker mention", async () => {
    await addMatch(1);
    await deliverDue(pool, deps(D1));
    expect(sent[0]!.text).not.toMatch(/tracker/i); expect(sent[0]!.html).not.toMatch(/tracker/i);
    await pool.query("update users set sheet_id='sheetXYZ'");
    await addMatch(2); await deliverDue(pool, deps(D2));
    expect(sent[1]!.text).toContain("Open your tracker → https://docs.google.com/spreadsheets/d/sheetXYZ/edit");
    expect(sent[1]!.html).toContain('href="https://docs.google.com/spreadsheets/d/sheetXYZ/edit">Open your tracker →</a>');
  });

  it("reset-delivery clears every field the selection reads: the next digest has no 'Still open', and a skipped row blocks a same-day catch-up", async () => {
    for (let i = 0; i < 4; i++) await addMatch(i, { score: 90 - i });
    await deliverDue(pool, deps(D1));
    const { resetDelivery } = await import("../src/reset.js");
    expect((await resetDelivery(pool, "u@test.example", new Date(D1))).matchesReset).toBe(4);
    const left = await pool.query("select count(*)::int n from matches where delivered_at is not null or last_shown_at is not null or times_shown > 0 or digest_id is not null or digest_position is not null or link_url is not null");
    expect(left.rows[0].n).toBe(0);
    expect((await deliverDue(pool, deps(D1)))[0]).toMatchObject({ outcome: "already_done" });          // nothing resent the same local day
    expect((await deliverDue(pool, deps(D2)))[0]).toMatchObject({ newCount: 4, stillOpenCount: 0 });   // first real digest: everything is new, nothing still open
  });

  it("a redirected (test) send is not a real send: those items are New, never Still open, in the user's real digest", async () => {
    for (let i = 0; i < 3; i++) await addMatch(i, { score: 90 - i });
    await deliverDue(pool, deps(D1, { redirect: { "u@test.example": "me+test@example.com" } }));
    expect(sent[0]!.to).toBe("me+test@example.com");
    const r = (await deliverDue(pool, deps(D2)))[0]!;
    expect(r).toMatchObject({ newCount: 3, stillOpenCount: 0 });
    expect(sent[1]!.to).toBe("u@test.example");
    const r3 = (await deliverDue(pool, deps(D3)))[0]!;                                                 // after a REAL send the same items are legitimately still open
    expect(r3).toMatchObject({ newCount: 0, stillOpenCount: 3 });
  });

  it("a dismissed match never returns in a digest", async () => {
    await addMatch(1, { company: "KeepCo" }); await addMatch(2, { company: "DismissedCo" });
    await pool.query("update matches set dismissed_at=now(), dismissed_reason='pure SWE' where posting_id='greenhouse:a:2'");
    await deliverDue(pool, deps(D1));
    expect(sent[0]!.text).toContain("KeepCo");
    expect(sent[0]!.text).not.toContain("DismissedCo");
  });

  it("max_age_days: a posting older than the cap with no future deadline is excluded outright; a short digest is fine", async () => {
    await addMatch(1, { company: "FreshCo" }); await addMatch(2, { company: "AncientCo" });
    await pool.query("update postings set posted='2026-10-20' where id='greenhouse:a:1'");
    await pool.query("update postings set posted='2026-03-01' where id='greenhouse:a:2'");      // ~238d before D1 (cap 180)
    expect((await deliverDue(pool, deps(D1)))[0]!).toMatchObject({ outcome: "sent", newCount: 1 });
    expect(sent[0]!.text).toContain("FreshCo");
    expect(sent[0]!.text).not.toContain("AncientCo");
  });

  it("first digest = backfill of the top daily_max open matches; subject says 'to start'; unsubscribe link + headers + signature", async () => {
    for (let i = 0; i < 20; i++) await addMatch(i, { score: 90 - i });
    const r = (await deliverDue(pool, deps(D1)))[0]!;
    expect(r).toMatchObject({ outcome: "sent", newCount: 10, stillOpenCount: 0 });
    const m = sent[0]!;
    expect(m.subject).toMatch(/10 to start/);
    expect(m.to).toBe("u@test.example");
    const link = new URL(m.headers!["List-Unsubscribe"]!.replace(/[<>]/g, ""));
    expect(link.searchParams.get("u")).toBe(userId);
    expect(link.searchParams.get("t")).toBe(unsubSig("sekret", userId));
    expect(m.headers!["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(m.text).toContain("Unsubscribe:");
    expect(m.html).toContain("<!doctype html>");
    for (const u of m.text.match(/https:\/\/real\.test\/\d+/g)!) expect(u).toMatch(/^https:\/\/real\.test\/\d+$/);
    expect((await pool.query("select count(*)::int n from matches where delivered_at is not null")).rows[0].n).toBe(10);
  });

  it("next day: new matches first; shortfall filled with 'Still open', labelled; actioned and closed ones never come back", async () => {
    for (let i = 0; i < 6; i++) await addMatch(i, { score: 80 - i });
    await deliverDue(pool, deps(D1));
    await addMatch(100, { score: 66 });                                            // the only new match
    await pool.query("update matches set status='applied' where posting_id='greenhouse:a:0'");   // actioned
    await pool.query("update postings set closed_at=now() where id='greenhouse:a:1'");          // closed
    const r = (await deliverDue(pool, deps(D2)))[0]!;
    expect(r).toMatchObject({ outcome: "sent", newCount: 1, stillOpenCount: 3 });          // up to 3 still open, however many are left
    const m = sent[1]!;
    expect(m.subject).toMatch(/1 new, 3 still open/);
    expect(m.text).toContain("--- NEW FOR YOU ---");
    expect(m.text).toContain("--- STILL OPEN ---");
    expect(m.text).not.toMatch(/real\.test\/0\b/);
    expect(m.text).not.toMatch(/real\.test\/1\b/);
    expect(m.text).toMatch(/closed since yesterday/);
  });

  it("nothing new and nothing still open -> a short 'No new matches today' email, still recorded as sent", async () => {
    await addMatch(1);
    await deliverDue(pool, deps(D1));
    await pool.query("update matches set status='applied'");
    const r = (await deliverDue(pool, deps(D2)))[0]!;
    expect(r).toMatchObject({ outcome: "sent", newCount: 0, stillOpenCount: 0 });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.subject).toMatch(/No new matches today/);
    expect(sent[1]!.text).toContain("No new matches today.");
    expect((await pool.query("select status from digests where local_date='2026-10-26'")).rows[0].status).toBe("sent");
    expect((await deliverDue(pool, deps("2026-10-26T20:00:00Z")))[0]!.outcome).toBe("already_done");   // once per day
  });

  it("no new matches: the email carries the still-open list; Interested stays in it, Applied and Not interested never do; repeats are never under New for you", async () => {
    for (let i = 0; i < 5; i++) await addMatch(i, { score: 80 - i });
    await deliverDue(pool, deps(D1));
    await pool.query("update matches set status='interested' where posting_id='greenhouse:a:0'");
    await pool.query("update matches set status='applied' where posting_id='greenhouse:a:1'");
    await pool.query("update matches set status='not_interested' where posting_id='greenhouse:a:2'");
    const r = (await deliverDue(pool, deps(D2)))[0]!;
    expect(r).toMatchObject({ outcome: "sent", newCount: 0, stillOpenCount: 3 });
    const t = sent[1]!.text;
    expect(sent[1]!.subject).toMatch(/No new matches today, 3 still open/);
    expect(t).toContain("No new matches today. These earlier matches are still open:");
    expect(t).not.toContain("--- NEW FOR YOU ---");
    expect(t).toMatch(/real\.test\/0\b/);                         // Interested stays
    expect(t).not.toMatch(/real\.test\/1\b/);                     // Applied
    expect(t).not.toMatch(/real\.test\/2\b/);                     // Not interested
  });

  it("still open is least recently shown first", async () => {
    for (let i = 0; i < 4; i++) await addMatch(i, { score: 80 - i });
    await deliverDue(pool, deps(D1));
    await pool.query("update matches set last_shown_at = '2026-10-01' where posting_id='greenhouse:a:3'");
    await pool.query("update matches set last_shown_at = '2026-10-10' where posting_id='greenhouse:a:2'");
    await pool.query("update matches set last_shown_at = '2026-10-20' where posting_id in ('greenhouse:a:0','greenhouse:a:1')");
    await deliverDue(pool, deps(D2));
    const t = sent[1]!.text;
    expect(t.indexOf("real.test/3")).toBeGreaterThan(-1);
    expect(t.indexOf("real.test/3")).toBeLessThan(t.indexOf("real.test/2"));
    expect(t.match(/real\.test\/\d+/g)).toHaveLength(3);
  });

  it("send failure: digest marked failed, nothing marked shown, alert raised, next run retries and sends once", async () => {
    await addMatch(1);
    failNext = true;
    const r = (await deliverDue(pool, deps(D1)))[0]!;
    expect(r.outcome).toBe("failed");
    expect(alerts[0]).toMatch(/deliver failed for u@test.example/);
    expect((await pool.query("select count(*)::int n from matches where delivered_at is not null")).rows[0].n).toBe(0);
    expect((await deliverDue(pool, deps("2026-10-25T14:00:00Z")))[0]!.outcome).toBe("sent");
    expect(sent).toHaveLength(1);
  });

  it("an unsubscribed (paused) user gets nothing", async () => {
    await addMatch(1);
    await pool.query("update users set status='paused'");
    expect((await deliverDue(pool, deps(D1)))[0]!.outcome).toBe("paused");
    expect(sent).toHaveLength(0);
  });

  it("one role posted per office is one item; stale-version matches are not delivered", async () => {
    await addMatch(1, { title: "Credit Analyst (Atlanta)", score: 70, city: ["Atlanta", "GA"], company: "SameCo" });
    await addMatch(2, { title: "Credit Analyst (Seattle)", score: 65, city: ["Seattle", "WA"], company: "SameCo" });
    await addMatch(3, { title: "Other Role", score: 60 });
    await pool.query("update matches set verify_sig = 'verified-against-an-older-profile' where posting_id='greenhouse:a:3'");
    const r = (await deliverDue(pool, deps(D1)))[0]!;
    expect(r.newCount).toBe(1);
    expect((await pool.query("select count(*)::int n from matches where delivered_at is not null")).rows[0].n).toBe(2);   // both copies marked shown
  });
});

function fakeSheets(legacy?: string[][]) {
  const tabs: Record<string, { header: string[] | null; rows: string[][] }> = { [JOBS]: { header: legacy ? legacy[0]! : null, rows: legacy ? legacy.slice(1) : [] }, [DETAILS]: { header: null, rows: [] } };
  const calls: string[] = [];
  const tabOf = (range: string) => tabs[range.split("!")[0]!]!;
  const api: SheetsApi = {
    async ensureTab(_s, spec) { calls.push(`ensure:${spec.title}`); return spec.title === DETAILS ? 777 : 1; },
    async getValues(_s, range) { const t = tabOf(range); return /^[A-Za-z]+!A1:/.test(range) ? (t.header ? [t.header] : []) : t.rows.map((r) => [...r]); },
    async replaceAll(_s, spec, rows) { calls.push(`replace:${spec.title}`); const t = tabs[spec.title]!; t.header = spec.headers; t.rows.splice(0, t.rows.length, ...rows.map((r) => [...r])); },
  };
  return { rows: tabs[JOBS]!.rows, tabs, api, calls };
}

describe("sheet tracker", () => {
  it("preview: reports what a sync would change and writes nothing to the Sheet or the database", async () => {
    for (let i = 0; i < 2; i++) await addMatch(i, { score: 80 - i });
    await pool.query("update users set sheet_id='sheet1'");
    const { tabs, api, calls } = fakeSheets();
    await deliverDue(pool, deps(D1, { sheet: makeSheetSync(api) }));
    const snapshot = async () => JSON.stringify([tabs, (await pool.query("select posting_id, status, notes, sheet_status, sheet_notes, dismissed_at from matches order by 1")).rows]);
    calls.length = 0;

    let before = await snapshot();
    expect(await previewSheetSync(api, pool, userId)).toMatchObject({ sheetUnchanged: true, database: {} });

    // as right after migration 0023: nothing remembered yet. Only bookkeeping would be written
    await pool.query("update matches set sheet_status=null, sheet_notes=null");
    before = await snapshot();
    expect(await previewSheetSync(api, pool, userId)).toMatchObject({ sheetUnchanged: true, database: { "sheet baseline": 1 } });
    expect(await snapshot()).toBe(before);

    await pool.query("update matches set status='applied', notes='called' where posting_id='greenhouse:a:1'");
    before = await snapshot();
    const p = await previewSheetSync(api, pool, userId);
    expect(p.sheetUnchanged).toBe(false);
    expect(p.jobs).toMatchObject({ added: [], removed: [] });
    expect(p.jobs.changed.map((c) => [c.column, c.to])).toEqual(expect.arrayContaining([["Status", "Applied"], ["Notes", "called"]]));

    tabs[JOBS]!.rows[0]![J.status] = "Interested";                     // an edit made in the Sheet, not yet synced
    before = await snapshot();
    expect((await previewSheetSync(api, pool, userId)).database["status from the Sheet"]).toBe(1);
    expect(await snapshot()).toBe(before);
    expect(calls).toEqual([]);                                          // neither ensureTab nor replaceAll ever reached the Sheet
  });

  it("compact row per job; Status/Notes are user-owned: never overwritten, edits flow into the DB; closed refreshes Open?; deleted rows return once", async () => {
    for (let i = 0; i < 3; i++) await addMatch(i, { score: 80 - i });
    await pool.query("update users set sheet_id='sheet1'");
    const { tabs, api } = fakeSheets();
    const sync = makeSheetSync(api);
    await deliverDue(pool, deps(D1, { sheet: sync }));
    const rows = tabs[JOBS]!.rows;
    expect(rows).toHaveLength(3);
    expect(rows[0]![J.status]).toBe("New");
    expect(rows[0]![J.apply]).toMatch(/^=HYPERLINK\("https:\/\/real\.test\/\d","Apply"\)$/);
    expect(rows[0]![J.id]).toMatch(/^greenhouse:a:\d$/);
    expect(rows[0]![J.match]).toMatch(/^=HYPERLINK\("#gid=777&range=A\d+","\d of \d requirements met( \(\+\d partly\))?"\)$/);
    const target = rows.find((r) => r[J.id] === "greenhouse:a:1")!;
    target[J.status] = "Applied"; target[J.notes] = "emailed recruiter";
    expect(await sync.sync(pool, userId)).toMatchObject({ statusFromSheet: 1, notesFromSheet: 1, inserted: 0 });
    expect((await pool.query("select status, notes from matches where posting_id='greenhouse:a:1'")).rows[0]).toEqual({ status: "applied", notes: "emailed recruiter" });
    await pool.query("update postings set closed_at=now() where id in ('greenhouse:a:1','greenhouse:a:2')");
    expect(await sync.sync(pool, userId)).toMatchObject({ dismissed: 1 });
    // closed with nothing in Status/Notes: removed for good (dismissed); closed but acted on: stays, shown as Closed
    expect(rows.find((x) => x[J.id] === "greenhouse:a:2")).toBeUndefined();
    expect((await pool.query("select dismissed_reason from matches where posting_id='greenhouse:a:2'")).rows[0]).toEqual({ dismissed_reason: "closed" });
    const kept = rows.find((x) => x[J.id] === "greenhouse:a:1")!;
    expect(kept[J.open]).toMatch(/^Closed [A-Z][a-z]{2} \d+$/);
    expect(kept[J.status]).toBe("Applied");
    expect(kept[J.notes]).toBe("emailed recruiter");
    const gone = rows.find((x) => x[J.id] === "greenhouse:a:3")!;
    rows.splice(rows.indexOf(gone), 1);                                         // a deleted (not dismissed) row returns once
    expect((await sync.sync(pool, userId)).inserted).toBe(1);
    expect(tabs[JOBS]!.rows).toHaveLength(2);
    expect(await sync.sync(pool, userId)).toMatchObject({ inserted: 0, closedUpdated: 0, refreshed: 0, statusFromSheet: 0, notesFromSheet: 0, rewroteJobs: false, rewroteDetails: false });
  });

  it("dashboard edits survive a pipeline re-run and a Sheet sync; later Sheet edits still flow in", async () => {
    await addMatch(1, { score: 80 }); await addMatch(2, { score: 70 });
    await pool.query("update users set sheet_id='sheet1'");
    const { tabs, api } = fakeSheets();
    const sync = makeSheetSync(api);
    await deliverDue(pool, deps(D1, { sheet: sync }));
    const row = () => tabs[JOBS]!.rows.find((r) => r[J.id] === "greenhouse:a:1")!;
    const stored = async () => (await pool.query("select status, notes from matches where posting_id='greenhouse:a:1'")).rows[0];

    // dashboard edit while the Sheet still says New / empty; then the pipeline re-scores the match
    await pool.query("update matches set status='applied', notes='sent resume' where posting_id='greenhouse:a:1'");
    await pool.query("select upsert_match(user_id, posting_id, true, null, verify_result, 55, profile_version, criteria_version, verify_sig) from matches where posting_id='greenhouse:a:1'");
    expect(await sync.sync(pool, userId)).toMatchObject({ statusFromSheet: 0, notesFromSheet: 0 });
    expect(await stored()).toEqual({ status: "applied", notes: "sent resume" });
    expect([row()[J.status], row()[J.notes]]).toEqual(["Applied", "sent resume"]);

    // a later Sheet edit wins over an unchanged database
    row()[J.status] = "Interested";
    await sync.sync(pool, userId);
    expect(await stored()).toEqual({ status: "interested", notes: "sent resume" });

    // both sides changed: dashboard status wins, both notes are kept; "back to New" in the dashboard also sticks
    await pool.query("update matches set status='new', notes='web note' where posting_id='greenhouse:a:1'");
    row()[J.status] = "Not interested"; row()[J.notes] = "sheet note";
    await sync.sync(pool, userId);
    expect(await stored()).toEqual({ status: "new", notes: "web note | sheet note" });
    expect(await sync.sync(pool, userId)).toMatchObject({ statusFromSheet: 0, notesFromSheet: 0, rewroteJobs: false });
  });

  it("the old 19-column layout is migrated: user Status/Notes are saved, then the tab is rebuilt compactly", async () => {
    await addMatch(1, { score: 80 }); await addMatch(2, { score: 70 });
    await pool.query("update users set sheet_id='sheet1'");
    const f0 = fakeSheets();
    await deliverDue(pool, deps(D1, { sheet: makeSheetSync(f0.api) }));            // delivered, new layout in a throwaway fake
    // build the legacy sheet by hand: 19 columns, Score in column B, Status col A, Notes col R, id col S
    const header = ["Status", "Score", "Added", "Company", "Role", "Locations", "Pay", "Type", "What it is", "Match", "✅ Meets (your resume)", "🟡 Partly", "❌ Missing", "❓ Unclear", "Soft skills", "Apply", "Open?", "Notes", "id"];
    const legacyRow = (id: string, status: string, notes: string) => { const r = new Array(19).fill("x"); r[0] = status; r[17] = notes; r[18] = id; return r; };
    const { tabs, api, calls } = fakeSheets([header, legacyRow("greenhouse:a:1", "Interviewing", "phone screen Tue"), legacyRow("greenhouse:a:2", "Pass", "")]);
    const r = await makeSheetSync(api).sync(pool, userId);
    expect(r).toMatchObject({ migrated: true, statusFromSheet: 2, notesFromSheet: 1 });
    expect((await pool.query("select posting_id, status, notes from matches order by posting_id")).rows).toEqual([
      { posting_id: "greenhouse:a:1", status: "interviewing", notes: "phone screen Tue" }, { posting_id: "greenhouse:a:2", status: "not_interested", notes: null }]);           // the older "Pass" is now Not interested
    expect(tabs[JOBS]!.header).toEqual(["Status", "Added", "Company", "Role", "Location", "Pay", "Type", "Match", "Missing", "Posted", "Deadline", "Apply", "Open?", "Notes", "Score", "id", "sig"]);
    const row = tabs[JOBS]!.rows.find((x) => x[J.id] === "greenhouse:a:1")!;
    expect(row[J.status]).toBe("Applied");                                                  // "Interviewing" is no longer offered: the row reads Applied
    expect(row[J.notes]).toBe("phone screen Tue");
    expect(calls).toContain("replace:Jobs");
    // second sync is a plain refresh, not another migration
    expect((await makeSheetSync(api).sync(pool, userId)).migrated).toBe(false);
  });

  it("Details tab: one row per requirement with a short label, a status icon and ONE truncated resume line", async () => {
    await addMatch(1);
    const long = "Example State University — BS Logistics, Economics minor, " + "very long line ".repeat(30);
    await pool.query("update matches set verify_result = jsonb_set(verify_result, '{requirements}', $2::jsonb) where user_id=$1", [userId, JSON.stringify([
      { text: "Bachelor's degree in Accounting or Finance", short: "Accounting degree", type: "required", kind: "degree", status: "met", cited: [{ id: 5, text: long }, { id: 6, text: "second line" }], note: "" },
      { text: "3+ years of experience", type: "required", kind: "yoe", status: "not_met", cited: [], note: "about 1 year" },
      { text: "Strong communication", short: "Communication", type: "preferred", kind: "soft", status: "unclear", cited: [], note: "" }])]);
    await pool.query("update users set sheet_id='s'");
    const { tabs, api } = fakeSheets();
    expect((await deliverDue(pool, deps(D1, { sheet: makeSheetSync(api) })))[0]!.outcome).toBe("sent");
    const det = tabs[DETAILS]!.rows;
    expect(tabs[DETAILS]!.header).toEqual(["Requirement", "Status", "Resume line", "job id"]);
    expect(det).toHaveLength(4);                                        // block header + 3 requirements, no repeated Company/Role
    expect(det[0]![D.requirement]).toMatch(/ — .+ · 1 of 2 requirements met$/);
    expect(det[0]![D.id]).toBe("greenhouse:a:1");
    expect(det[1]![D.requirement]).toBe("Accounting degree");
    expect(det[1]![D.status]).toBe("✅");
    expect(det[1]![D.resume].length).toBeLessThanOrEqual(150);
    expect(det[1]![D.resume].endsWith("…")).toBe(true);
    expect(det[1]![D.resume]).not.toContain("second line");           // only ONE cited line
    expect(det[2]).toMatchObject({ [D.requirement]: "3+ yrs experience", [D.status]: "❌", [D.resume]: "— not on resume" });
    expect(det[3]![D.requirement]).toBe("Communication (pref.) (soft)");
  });

  it("Jobs sorted Company A-Z then newest then Match; dates read 'Nov 8'; Details blocks follow the same order with a blank row between and links that land on each block", async () => {
    await addMatch(1, { score: 70, company: "Zeta" }); await addMatch(2, { score: 80, company: "Alpha", title: "Quantum Analyst", summary: "Models quantum risk for lenders." }); await addMatch(3, { score: 75, company: "Alpha", title: "Treasury Intern Program", summary: "Runs the campus recruiting calendar." });
    await pool.query("update users set sheet_id='s'");
    const { tabs, api } = fakeSheets();
    await deliverDue(pool, deps(D1, { sheet: makeSheetSync(api) }));
    const rows = tabs[JOBS]!.rows;
    expect(rows.map((r) => r[J.company])).toEqual(["Alpha", "Alpha", "Zeta"]);
    expect(rows[0]![J.added]).toMatch(/^\d{5}$/);                      // a real date (serial), shown "mmm d" by the sheet format
    const det = tabs[DETAILS]!.rows;
    const heads = det.map((r, i) => [r, i + 2] as const).filter(([r]) => r[D.id]);
    expect(heads.map(([r]) => r[D.id])).toEqual(rows.map((r) => r[J.id]));                  // same order as Jobs
    rows.forEach((r, i) => expect(r[J.match]).toContain(`#gid=777&range=A${heads[i]![1]}"`));
    expect(det.filter((r) => r.every((c) => c === ""))).toHaveLength(2);                    // one blank row between 3 blocks
    expect(new Set(rows.map((r) => r[J.id])).size).toBe(rows.length);                       // one row per posting
  });

  it("same company + title in several places is ONE row with the other postings in its Details block; a Status edit applies to the whole group", async () => {
    await addMatch(1, { company: "Gco", title: "Credit Analyst", city: ["Atlanta", "GA"], score: 70 }); await addMatch(2, { company: "Gco", title: "Credit Analyst", city: ["Seattle", "WA"], score: 72 });
    await addMatch(3, { company: "Gco", title: "Treasury Intern Program", summary: "Runs the campus recruiting calendar.", score: 60 });
    await pool.query("update users set sheet_id='s'");
    const { tabs, api } = fakeSheets();
    const sync = makeSheetSync(api);
    await deliverDue(pool, deps(D1, { sheet: sync }));
    const rows = tabs[JOBS]!.rows;
    expect(rows.map((r) => r[J.role])).toEqual(expect.arrayContaining(["Credit Analyst", "Treasury Intern Program"]));
    expect(rows).toHaveLength(2);                                                   // different titles of one company: separate adjacent rows; same title: one row
    const g = rows.find((r) => r[J.role] === "Credit Analyst")!;
    expect(tabs[DETAILS]!.rows.filter((r) => r[D.requirement].startsWith("Also posted:"))).toHaveLength(1);
    g[J.status] = "Applied";
    await sync.sync(pool, userId);
    expect((await pool.query("select status from matches where posting_id in ('greenhouse:a:1','greenhouse:a:2') order by 1")).rows).toEqual([{ status: "applied" }, { status: "applied" }]);
    expect((await sync.sync(pool, userId))).toMatchObject({ rewroteJobs: false, rewroteDetails: false, statusFromSheet: 0 });
  });

  it("job row is compact: short location, Match as met/total, Missing capped near 60 chars, Score hidden column holds the number", async () => {
    await addMatch(1, { score: 80, city: ["Austin", "TX"], company: "Acme" });
    await pool.query("update matches set verify_result = jsonb_set(verify_result, '{requirements}', $2::jsonb) where user_id=$1", [userId, JSON.stringify([
      { text: "a", short: "3+ yrs experience", type: "required", kind: "yoe", status: "not_met", cited: [], note: "x" },
      { text: "b", short: "Excel financial modeling", type: "required", kind: "skill", status: "partial", cited: [], note: "x" },
      { text: "c", short: "Underwriting experience at a lender", type: "required", kind: "skill", status: "partial", cited: [], note: "x" },
      { text: "d", short: "CPA", type: "required", kind: "cert", status: "met", cited: [], note: "" }])]);
    await pool.query("update users set sheet_id='s'");
    // two places sharing the digest, so the row names the city the job was counted under
    await pool.query("update criteria set config = jsonb_set(config, '{output,location_shares}', $1::jsonb)",
      [JSON.stringify([{ name: "Dallas", locations: [{ city: "Dallas", state: "TX" }], share: 0.5 }, { name: "Austin", locations: [{ city: "Austin", state: "TX" }], share: 0.5 }])]);
    const { tabs, api } = fakeSheets();
    await deliverDue(pool, deps(D1, { sheet: makeSheetSync(api) }));
    const r = tabs[JOBS]!.rows[0]!;
    expect(r[J.location]).toBe("Dallas, TX (also Austin)");   // the city it was counted under, same as the email
    expect(r[J.match]).toMatch(/,"1 of 4 requirements met( \(\+\d partly\))?"\)$/);
    expect(r[J.missing].length).toBeLessThanOrEqual(60);
    expect(r[J.missing].startsWith("3+ yrs experience, Excel financial modeling (partly)")).toBe(true);
    expect(r[J.score]).toBe("64");                              // 80 x 0.8 (one required item not met), recomputed at delivery
    expect(r[J.pay]).toBe("$100K–$120K");
    for (const c of r) expect(c.length).toBeLessThan(120);            // nothing paragraph-sized in the Jobs tab
  });

  it("daily_max is the total email size: New first, Still open only fills what is left; subject counts add up", async () => {
    for (let i = 0; i < 10; i++) await addMatch(i, { score: 90 - i, company: `Co${i}` });
    await deliverDue(pool, deps(D1));                                              // 10 delivered
    for (let i = 100; i < 108; i++) await addMatch(i, { score: 60, company: `New${i}` });   // 8 new
    const r = (await deliverDue(pool, deps(D2)))[0]!;
    expect(r).toMatchObject({ outcome: "sent", newCount: 8, stillOpenCount: 2 });  // 8 + 2 = daily_max, not 8 + 3
    expect(sent[1]!.subject).toMatch(/8 new, 2 still open/);
    for (let i = 200; i < 215; i++) await addMatch(i, { score: 60, company: `More${i}` });  // 15 new
    const r3 = (await deliverDue(pool, deps(D3)))[0]!;
    expect(r3).toMatchObject({ newCount: 10, stillOpenCount: 0 });
    expect(sent[2]!.subject).not.toMatch(/still open/);
  });

  it("the Sheet is the full tracker: every delivered job is a row even when the email's cap (daily_max) was lower", async () => {
    for (let i = 0; i < 12; i++) await addMatch(i, { score: 90 - i, company: `Co${i}` });
    await pool.query("update users set sheet_id='sheet1'");
    const { tabs, api } = fakeSheets();
    const sync = makeSheetSync(api);
    expect((await deliverDue(pool, deps(D1, { sheet: sync })))[0]).toMatchObject({ newCount: 10 });
    expect(tabs[JOBS]!.rows).toHaveLength(10);
    expect((await deliverDue(pool, deps(D2, { sheet: sync })))[0]).toMatchObject({ newCount: 2, stillOpenCount: 3 });
    expect(tabs[JOBS]!.rows).toHaveLength(12);                       // the 10 + the 2 new; still-open repeats are not duplicated
  });

  it("applied matches don't come back as 'Still open' after the sheet marks them", async () => {
    for (let i = 0; i < 2; i++) await addMatch(i, { score: 80 - i });
    await pool.query("update users set sheet_id='sheet1'");
    const { tabs, api } = fakeSheets();
    const sync = makeSheetSync(api);
    await deliverDue(pool, deps(D1, { sheet: sync }));
    for (const r of tabs[JOBS]!.rows) r[J.status] = "Applied";
    await sync.sync(pool, userId);
    expect((await deliverDue(pool, deps(D2, { sheet: sync })))[0]).toMatchObject({ outcome: "sent", newCount: 0, stillOpenCount: 0 });
  });
});

describe("compact digest + tracker detail", () => {
  it("email item is four lines (title, office · pay, one sentence, requirements + Apply) with no score; the same title in two offices is one entry", async () => {
    await addMatch(1, { title: "Senior - Marine Advisory Services", score: 72, company: "Contoso Marine", city: ["Dallas", "TX"] });
    await addMatch(2, { title: "Senior - Marine Advisory Services", score: 65, company: "Contoso Marine", city: ["Austin", "TX"] });
    await pool.query("update matches set verify_result = jsonb_set(verify_result, '{role_summary}', '\"Surveys hulls. Also other things.\"') where user_id=$1", [userId]);
    expect((await deliverDue(pool, deps(D1)))[0]).toMatchObject({ outcome: "sent", newCount: 1 });
    const lines = sent[0]!.text.split("\n");
    const i = lines.indexOf("Contoso Marine — Senior - Marine Advisory Services");
    expect(i).toBeGreaterThan(0);
    expect(lines[i + 1]).toBe("Dallas, TX · $100K–$120K");          // the location shown is the linked posting's own
    expect(lines[i + 2]).toBe("Surveys hulls.");
    expect(lines[i + 3]).toBe("1 of 1 requirements met · Apply: https://real.test/1");
    expect(sent[0]!.text).not.toMatch(/score/i);
    expect((await pool.query("select count(*)::int n from matches where delivered_at is not null")).rows[0].n).toBe(2);   // the folded role counts as shown
  });

  it("the tracker row carries the full ✅/🟡/❌/❓ breakdown with cited resume lines; the email does not", async () => {
    await addMatch(1);
    await pool.query("update users set sheet_id='s1'");
    await pool.query(`update matches set verify_result = jsonb_set(verify_result, '{requirements}', $2::jsonb) where user_id=$1`, [userId, JSON.stringify([
      { text: "BS Logistics", type: "required", kind: "degree", status: "met", cited: [{ id: 5, text: "Example State — BS Logistics" }], note: "" },
      { text: "3+ years experience", type: "required", kind: "yoe", status: "not_met", cited: [{ id: 2, text: "Contoso — Associate (current)" }], note: "about 1 year" },
      { text: "Excel modeling", type: "required", kind: "skill", status: "partial", cited: [{ id: 6, text: "Skills: data analytics tools" }], note: "Excel not named" },
      { text: "Bloomberg", type: "preferred", kind: "tool", status: "unclear", cited: [], note: "" },
      { text: "Strong communication", type: "required", kind: "soft", status: "met", cited: [{ id: 3, text: "Led chapter of 100+" }], note: "" },
    ])]);
    const { tabs, api } = fakeSheets();
    await deliverDue(pool, deps(D1, { sheet: makeSheetSync(api) }));
    expect(tabs[JOBS]!.rows[0]![J.match]).toMatch(/,"1 of 3 requirements met( \(\+\d partly\))?"\)$/);                     // ✅ only, soft excluded
    const det = tabs[DETAILS]!.rows;
    expect(det.map((d) => d[D.status])).toEqual(["", "✅", "❌", "🟡", "❓", "✅"]);
    expect(det[1]![D.resume]).toBe("Example State — BS Logistics");
    expect(det.find((d) => d[D.status] === "❌")![D.resume]).toBe("Contoso — Associate (current)");
    const email = sent[0]!.text;
    expect(email).toContain("1 of 3 requirements met (+1 partly) · Missing: 3+ yrs experience, Excel modeling (partly)");
    expect(email).not.toMatch(/Example State|Contoso|Soft skills|Bloomberg|↳/);
  });
});

describe("unsubscribe fallback", () => {
  it("trusted_recipient: no footer, no headers, never held without an https unsubscribe (non-trusted stay gated)", async () => {
    await addMatch(1);
    await pool.query("update users set trusted_recipient=true");
    const r = await deliverDue(pool, deps(D1, { unsubBase: null, unsubSecret: undefined, unsubMailto: "ops@test.example" }));
    expect(r[0]!.outcome).toBe("sent");
    expect(sent[0]!.headers!["List-Unsubscribe"]).toBeUndefined();
    expect(sent[0]!.text).not.toMatch(/unsubscribe|Reply to this email and everything is deleted/i);
    expect(sent[0]!.html).not.toMatch(/unsubscribe|Privacy/i);
    sent.length = 0; await pool.query("truncate digests"); await pool.query("update users set trusted_recipient=false");
    expect((await deliverDue(pool, deps(D1, { unsubBase: null, unsubSecret: undefined, unsubMailto: "ops@test.example" })))[0]!.outcome).toBe("no_unsubscribe");
  });
  it("without an https unsubscribe endpoint the operator's email carries a mailto: unsubscribe (and no one-click POST header)", async () => {
    await addMatch(1);
    const r = await deliverDue(pool, deps(D1, { unsubBase: null, unsubSecret: undefined, unsubMailto: "u@test.example" }));
    expect(r[0]!.outcome).toBe("sent");
    expect(sent[0]!.headers!["List-Unsubscribe"]).toBe("<mailto:u@test.example?subject=Unsubscribe>");
    expect(sent[0]!.headers!["List-Unsubscribe-Post"]).toBeUndefined();
    expect(sent[0]!.text).toContain("Unsubscribe: mailto:u@test.example?subject=Unsubscribe");
  });
  it("a paused user (local, resume pending) is skipped by delivery", async () => {
    await addMatch(1);
    await pool.query("update users set status='paused'");
    expect((await deliverDue(pool, deps(D1)))[0]!.outcome).toBe("paused");
    expect(sent).toHaveLength(0);
  });
});

describe("criteria edits apply at delivery without re-verifying", () => {
  const seniorFacts = { ...facts, seniority: "senior_ic" };
  const setWeights = (w: object) => pool.query("update criteria set config = jsonb_set(config, '{rank,seniority_weights}', $2::jsonb) where user_id=$1", [userId, JSON.stringify(w)]);

  it("a seniority weight change rescales scores and persists them, with no new verification (matches stay valid)", async () => {
    await addMatch(1, { score: 80 });
    await pool.query("update posting_extracts set facts=$1 where posting_id='greenhouse:a:1'", [seniorFacts]);
    await setWeights({ senior_ic: 0.9 });
    const before = (await pool.query("select verify_sig, criteria_version from matches")).rows[0];
    await deliverDue(pool, deps(D1));
    expect(sent[0]!.subject).toMatch(/1 to start/);                       // still delivered after a criteria change (version bump)
    expect(Number((await pool.query("select score from matches")).rows[0].score)).toBe(72);   // 80 x 0.9
    expect(before.criteria_version).toBeLessThan(
      (await pool.query<{ version: number }>("select version from criteria where user_id=$1", [userId])).rows[0]!.version);   // the edit DID bump criteria_version
  });

  it("with min_score 45, a weight that pushes a match under the floor removes it; raising the weight brings it back", async () => {
    await addMatch(1, { score: 80 });
    await pool.query("update posting_extracts set facts=$1 where posting_id='greenhouse:a:1'", [seniorFacts]);
    await setWeights({ senior_ic: 0.5 });                                  // 80 x 0.5 = 40 < 45
    expect((await deliverDue(pool, deps(D1)))[0]).toMatchObject({ outcome: "sent", newCount: 0 });
    await setWeights({ senior_ic: 0.8 });                                  // 64 >= 45
    expect((await deliverDue(pool, deps(D2)))[0]!.outcome).toBe("sent");
    expect(Number((await pool.query("select score from matches")).rows[0].score)).toBe(64);
  });

  it("hard filter edits apply at delivery too (exclude a seniority -> match disappears, filter_pass recorded)", async () => {
    await addMatch(1, { score: 80 });
    await pool.query("update criteria set config = jsonb_set(config, '{hard,seniority_excluded}', '[\"intern\",\"analyst\"]') where user_id=$1", [userId]);
    expect((await deliverDue(pool, deps(D1)))[0]).toMatchObject({ outcome: "sent", newCount: 0 });
    expect((await pool.query("select filter_pass from matches")).rows[0].filter_pass).toBe(false);
  });

  it("changing a category description invalidates verification (signature differs), changing weights does not", async () => {
    const row = (await pool.query<{ config: unknown }>("select config from criteria where user_id=$1", [userId])).rows[0]!;
    const c = CriteriaConfig.parse(row.config);
    const base = verifySignature(2, c.categories);
    expect(verifySignature(2, c.categories)).toBe(base);
    expect(verifySignature(3, c.categories)).not.toBe(base);                                                        // profile edit
    expect(verifySignature(2, c.categories.map((x, i) => (i === 0 ? { ...x, description: x.description + " plus" } : x)))).not.toBe(base);
    expect(verifySignature(2, c.categories.map((x) => ({ ...x, function_tags: [...x.function_tags, "extra"] })))).toBe(base);   // tags don't affect verification
    expect(verifySignature(2, c.categories.map((x, i) => (i === 0 ? { ...x, enabled: false } : x)))).not.toBe(base);
  });
});

describe("digest merges same-company, same-category, near-identical summaries", () => {
  it("Proseware-style pair: different titles are different roles, even with near-identical summaries (no merging)", async () => {
    const s1 = "Work with port crews to install, calibrate and maintain tide gauges across the Proseware harbour network.";
    const s2 = "Tide gauge technician working with port crews to install, calibrate and maintain tide gauges on the Proseware harbour network.";
    await pool.query("update criteria set config = jsonb_set(config, '{output,max_per_company}', '9') where user_id=$1", [userId]);
    await addMatch(1, { title: "Tide Gauge Technician", company: "Proseware", score: 78, summary: s1 });
    await addMatch(2, { title: "Tide Modelling Technician", company: "Proseware", score: 72, summary: s2 });
    await addMatch(3, { title: "Recruiter", company: "Proseware", score: 70, summary: "Source and hire engineers for the go-to-market organization at a startup." });
    await addMatch(4, { title: "Vessel Planner", company: "Proseware", category: "Operations Consulting", score: 69, summary: s2 });   // same text, other category
    await deliverDue(pool, deps(D1));
    const t = sent[0]!.text;
    expect(t).toMatch(/Proseware — Tide Gauge Technician\n/);
    expect(t).toMatch(/Proseware — Tide Modelling Technician\n/);                            // different title: its own entry
    expect(t).toMatch(/Proseware — Recruiter\n/);                                         // low summary similarity: separate
    expect(t).toMatch(/Proseware — Vessel Planner\n/);                                 // different category: separate
    expect((await pool.query("select count(*)::int n from matches where delivered_at is not null")).rows[0].n).toBe(4);
  });
  it("similar_summary_threshold is per-user: raising it to 1 disables the merge", async () => {
    await pool.query("update criteria set config = jsonb_set(config, '{output,similar_summary_threshold}', '1') where user_id=$1", [userId]);
    await addMatch(1, { title: "Tide Gauge Technician", company: "Proseware", score: 78, summary: "Work with port crews to maintain tide gauges on the harbour network." });
    await addMatch(2, { title: "Tide Modelling Technician", company: "Proseware", score: 72, summary: "Work with port crews to maintain tide gauges on the wider harbour network." });   // similar (< 1.0), not identical
    await deliverDue(pool, deps(D1));
    expect(sent[0]!.text).toMatch(/Proseware — Tide Modelling Technician\n/);
  });
});

import { redactor } from "../src/redact.js";
describe("secret redaction", () => {
  it("replaces secret env values (incl. JSON pieces and URL passwords) and leaves safe values", () => {
    const red = redactor({ API_TOKEN: "tok_abcdefghijkl", DB_URL: "postgresql://u:pa55w0rd-long@host/db", SA_JSON: JSON.stringify({ private_key: "KEYMATERIAL-123456", client_email: "svc@x.test" }), ALERT_TO: "me@x.test" }); // secret-scan:allow (fake fixture)   // dummy value for the redaction test (gitleaks:allow)
    const out = red("t=tok_abcdefghijkl pw=pa55w0rd-long k=KEYMATERIAL-123456 to=me@x.test");
    expect(out).toBe("t=[redacted:API_TOKEN] pw=[redacted:DB_URL] k=[redacted:SA_JSON] to=me@x.test");
  });
});

describe("digest notice when the day's checking didn't run", () => {
  const NOTE = "Couldn't check new jobs today — showing earlier matches.";
  it("a degraded match run puts the one-line note under the header; a healthy run does not", async () => {
    await addMatch(1);
    await pool.query("insert into runs (stage, user_id, stats, finished_at) values ('match',$1,'{\"degraded\":true}', now())", [userId]);
    expect((await deliverDue(pool, deps(D1)))[0]!.outcome).toBe("sent");
    expect(sent[0]!.text.split("\n").slice(0, 3).join("\n")).toContain(NOTE);
    expect(sent[0]!.html).toContain(NOTE);
    await addMatch(2);
    await pool.query("insert into runs (stage, user_id, stats, finished_at) values ('match',$1,'{\"degraded\":false}', now())", [userId]);
    await deliverDue(pool, deps(D2));
    expect(sent[1]!.text).not.toContain(NOTE);
  });
});

describe("stage-1 ranking in delivery", () => {
  /** a v2 (stage-1) match: addMatch writes the verify result; here it is overwritten with the new fields */
  async function v2(i: number, o: { category_fit?: string; level_fit?: string; fit?: number; reqs?: { status: string; kind?: string; text?: string }[] } = {}) {
    await addMatch(i);
    await pool.query("update posting_extracts set facts = jsonb_set(facts, '{seniority}', '\"unknown\"') where posting_id=$1", [`greenhouse:a:${i}`]);       // no seniority / years in the facts: the model's level_fit is used
    const reqs = (o.reqs ?? [{ status: "met" }, { status: "met" }]).map((r) => ({ text: r.text ?? "BS Logistics", type: "required", kind: r.kind ?? "skill", status: r.status, cited: [], note: "" }));
    await pool.query("update matches set verify_result = verify_result || $3::jsonb where user_id=$1 and posting_id=$2", [userId, `greenhouse:a:${i}`, JSON.stringify({ category_fit: o.category_fit ?? "core", level_fit: o.level_fit ?? "match", fit: o.fit ?? 70, requirements: reqs })]);
  }
  beforeEach(async () => { await pool.query("update criteria set config = jsonb_set(jsonb_set(config, '{rank,scoring}', '{}'), '{hard,yoe_gap_cut}', 'null')"); });   // stage 1 on (defaults), no experience-gap cut

  it("eligibility gates the digest: category none, under half the required met, and a dealbreaker ❌ never ship; fit does not", async () => {
    await v2(1, { fit: 5 });                                                                                     // low fit, eligible: ships (no min_score)
    await v2(2, { category_fit: "none", fit: 95 });
    await v2(3, { reqs: [{ status: "partial" }, { status: "not_met" }], fit: 95 });
    await v2(4, { reqs: [{ status: "met" }, { status: "met" }, { status: "not_met", kind: "license", text: "FINRA Series 7 license" }], fit: 95 });
    await v2(5, { category_fit: "adjacent" });
    const r = await deliverDue(pool, deps(D1));
    expect(r[0]).toMatchObject({ outcome: "sent", newCount: 2 });
    const shown = (await pool.query("select posting_id from matches where delivered_at is not null order by posting_id")).rows.map((x) => x.posting_id);
    expect(shown).toEqual(["greenhouse:a:1", "greenhouse:a:5"]);
  });

  it("orders by score: core + match beats adjacent and stretch, whatever the model's fit says; stores each item's digest position", async () => {
    await v2(1, { category_fit: "adjacent", fit: 99 });
    await v2(2, { level_fit: "stretch", fit: 99 });
    await v2(3, { fit: 10 });
    await deliverDue(pool, deps(D1));
    const pos = (await pool.query("select posting_id, digest_position, digest_id from matches where delivered_at is not null order by digest_position")).rows;
    expect(pos.map((x) => x.posting_id)).toEqual(["greenhouse:a:3", "greenhouse:a:2", "greenhouse:a:1"]);
    expect(pos.map((x) => x.digest_position)).toEqual([1, 2, 3]);
    expect(new Set(pos.map((x) => x.digest_id)).size).toBe(1);
  });

  it("the Sheet's Jobs tab is sorted by score, highest first: the email's order", async () => {
    await v2(1, { category_fit: "adjacent" });
    await v2(2, { reqs: [{ status: "met" }, { status: "not_met" }] });
    await v2(3, {});
    await v2(4, { level_fit: "stretch" });
    await pool.query("update users set sheet_id='sheet1'");
    const { tabs, api } = fakeSheets();
    const sync = makeSheetSync(api);
    await deliverDue(pool, deps(D1, { sheet: sync }));
    const sheetOrder = tabs[JOBS]!.rows.map((r) => r[J.id]);
    const emailOrder = (await pool.query("select posting_id from matches where delivered_at is not null order by digest_position")).rows.map((x) => x.posting_id);
    expect(sheetOrder).toEqual(emailOrder);
    expect(emailOrder[0]).toBe("greenhouse:a:3");
    const scores = tabs[JOBS]!.rows.map((r) => Number(r[J.score]));
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    for (const r of tabs[JOBS]!.rows) expect(r[J.match]).not.toMatch(/Tier|·\s*[ABC]\b/);
  });

  it("legacy results without the new fields still rank (read as core / match)", async () => {
    await addMatch(1);
    expect((await deliverDue(pool, deps(D1)))[0]).toMatchObject({ outcome: "sent", newCount: 1 });
  });
});

describe("Status dropdown (New, Interested, Applied, Not interested)", () => {
  it("offers exactly four choices; the older Interviewing / Pass are read, not offered", async () => {
    expect(STATUS_CHOICES).toEqual(["New", "Interested", "Applied", "Not interested"]);
  });
  it("a Status edit in the Sheet is saved to matches with a timestamp; an unchanged status keeps its timestamp", async () => {
    for (let i = 0; i < 3; i++) await addMatch(i, { score: 80 - i });
    await pool.query("update users set sheet_id='sheet1'");
    const { tabs, api } = fakeSheets();
    const sync = makeSheetSync(api);
    await deliverDue(pool, deps(D1, { sheet: sync }));
    const rows = tabs[JOBS]!.rows;
    rows.find((r) => r[J.id] === "greenhouse:a:0")![J.status] = "Not interested";
    rows.find((r) => r[J.id] === "greenhouse:a:1")![J.status] = "Interested";
    expect(await sync.sync(pool, userId)).toMatchObject({ statusFromSheet: 2 });
    const q = async () => (await pool.query("select posting_id, status, status_changed_at from matches order by posting_id")).rows;
    const a = await q();
    expect(a.map((x) => x.status)).toEqual(["not_interested", "interested", "new"]);
    expect(a[0].status_changed_at).toBeInstanceOf(Date); expect(a[1].status_changed_at).toBeInstanceOf(Date); expect(a[2].status_changed_at).toBeNull();
    await sync.sync(pool, userId);
    expect((await q())[0].status_changed_at).toEqual(a[0].status_changed_at);
    expect(tabs[JOBS]!.rows.find((r) => r[J.id] === "greenhouse:a:0")?.[J.status] ?? "Not interested").toBe("Not interested");
  });
  it("a Not interested match is never shown in a later digest", async () => {
    await addMatch(1); await addMatch(2);
    await pool.query("update matches set status='not_interested' where posting_id='greenhouse:a:1'");
    await deliverDue(pool, deps(D1));
    expect((await pool.query("select posting_id from matches where delivered_at is not null")).rows.map((x) => x.posting_id)).toEqual(["greenhouse:a:2"]);
  });
});

describe("being re-checked after a profile / category edit", () => {
  const edit = async (keep: boolean) => {
    const before = (await pool.query("select verify_sig from matches where user_id=$1", [userId])).rows[0]!.verify_sig;
    // the user renames their category in the dashboard: the stored grade is now for the old set
    await pool.query("update criteria set config = replace(config::text, 'Supply Chain Planning', 'Demand Planning')::jsonb, version = version + 1, prior_sigs = $2 where user_id=$1", [userId, keep ? [before] : []]);
  };

  it("stays in the email, labeled, until a new verification replaces it", async () => {
    await addMatch(1);
    await edit(true);
    expect((await deliverDue(pool, deps(D1)))[0]).toMatchObject({ outcome: "sent", newCount: 1 });
    expect(sent[0]!.text).toContain("being re-checked");
  });

  it("an old grade with no recorded edit is still not delivered", async () => {
    await addMatch(1);
    await edit(false);
    await deliverDue(pool, deps(D1));
    expect(sent[0]?.text ?? "").not.toContain("Role 1");
  });
});
