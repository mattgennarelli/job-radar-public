import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { verifyWorkdayLink, workdayParts } from "../src/linkcheck.js";
import { deliverDue } from "../src/deliver.js";
import { seedUser } from "../src/users.js";
import { CriteriaConfig, verifySignature } from "@job-radar/core";
import { readFileSync } from "node:fs";
import { startTestDb } from "./pgtest.js";

const U = "https://contoso.wd3.myworkdayjobs.com/US_Experienced_Careers/job/TX-Dallas/Deals-IT-Senior-Associate_772097WD";
const res = (status: number, body = "") => new Response(body, { status });

describe("workday link live check", () => {
  it("parses tenant / site / requisition for myworkdayjobs and myworkdaysite", () => {
    expect(workdayParts(U)).toMatchObject({ tenant: "contoso", site: "US_Experienced_Careers", req: "772097WD" });
    expect(workdayParts("https://wd501.myworkdaysite.com/recruiting/golubcapital/Golub_Capital_Careers/job/Dallas/Analyst_R-12166")).toMatchObject({ tenant: "golubcapital", site: "Golub_Capital_Careers", req: "R-12166" });
    expect(workdayParts("https://careers.ey.com/ey/job/Dallas-x/1")).toBeNull();
  });
  it("passes only when the page is 200 AND the job API for that path returns the requisition id", async () => {
    const ok: typeof fetch = async (u) => (String(u).includes("/wday/cxs/") ? res(200, '{"jobPostingInfo":{"jobReqId":"772097WD"}}') : res(200, "<html/>"));
    expect(await verifyWorkdayLink(U, ok)).toBe(true);
    const wrongId: typeof fetch = async (u) => (String(u).includes("/wday/cxs/") ? res(200, '{"jobPostingInfo":{"jobReqId":"999"}}') : res(200));
    expect(await verifyWorkdayLink(U, wrongId)).toBe(false);
    const pageGone: typeof fetch = async () => res(404);
    expect(await verifyWorkdayLink(U, pageGone)).toBe(false);
    const apiGone: typeof fetch = async (u) => (String(u).includes("/wday/cxs/") ? res(404) : res(200));
    expect(await verifyWorkdayLink(U, apiGone)).toBe(false);
    const boom: typeof fetch = async () => { throw new Error("net"); };
    expect(await verifyWorkdayLink(U, boom)).toBe(false);
  });
});

let pool: pg.Pool, stop: () => Promise<void>;
beforeAll(async () => ({ pool, stop } = await startTestDb()), 60_000);
afterAll(async () => stop?.());
beforeEach(async () => { await pool.query("truncate runs, digests, matches, posting_extracts, postings, sources, criteria, profiles, users restart identity cascade"); });

describe("digest uses the rewritten link only when it passes the live check", () => {
  const orig = "https://contoso.wd3.myworkdayjobs.com/US_Experienced_Careers/job/TX-Austin/Deals-IT-Senior-Associate_772097WD";
  async function setup() {
    const crit = JSON.parse(readFileSync(new URL("../../../data/fixtures/engine_criteria.json", import.meta.url), "utf8"));
    const userId = await seedUser(pool, { email: "u@test.example", timezone: "America/Chicago", plan: "free", resumeText: "BS Logistics", parsedProfile: {}, criteria: crit });
    await pool.query("insert into sources (name, type) values ('workday:contoso','workday')");
    await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) values ('workday:contoso:1',1,'Contoso','Deals Senior Associate','TX-Austin; TX-Dallas',$1,'d','k1')", [orig]);
    const facts = { seniority: "analyst", employment_type: "full_time", yoe_min: null, yoe_max: null, pay_min: 100000, pay_max: 120000, pay_period: "year", locations: [{ city: "Dallas", state: "TX", country: "US" }], workplace: "onsite", remote_scope: null, start_date: null, function_tags: ["demand_planning"], requirements: [] };
    await pool.query("insert into posting_extracts (posting_id, facts, model) values ('workday:contoso:1',$1,'t')", [facts]);
    const v = (await pool.query("select p.version pv, c.version cv, c.config from profiles p join criteria c using (user_id) where p.user_id=$1", [userId])).rows[0];
    await pool.query("select upsert_match($1,'workday:contoso:1',true,null,$2,70,$3,$4,$5)", [userId, JSON.stringify({ category: "Supply Chain Planning", fit: 70, role_summary: "Does deals.", why_fit: "w", requirements: [{ text: "BS Logistics", type: "required", kind: "degree", status: "met", note: "", short: "BS", cited: [{ id: 1, text: "BS Logistics" }] }] }), v.pv, v.cv, verifySignature(v.pv, CriteriaConfig.parse(v.config).categories)]);
  }
  const run = async (checkLink: (u: string) => Promise<boolean>) => {
    const sent: string[] = [];
    await deliverDue(pool, { mailer: { async send(m) { sent.push(m.text); return { id: "x" }; } }, alert: async () => {}, now: new Date("2026-10-26T13:00:00Z"), from: "x", unsubBase: "https://x.example/unsubscribe", unsubSecret: "s", sheet: null, checkLink } as never);
    return sent[0] ?? "";
  };
  it("passes -> Dallas link; fails -> the original feed URL and its own location", async () => {
    await setup();
    const good = await run(async () => true);
    expect(good).toContain("/job/TX-Dallas/");
    expect(good).toContain("Dallas, TX");
    await pool.query("truncate digests"); await pool.query("update matches set delivered_at=null, times_shown=0, last_shown_at=null");
    const bad = await run(async () => false);
    expect(bad).toContain(orig);
    expect(bad).not.toContain("/job/TX-Dallas/");
    expect(bad).toContain("Austin, TX");
  });
});
