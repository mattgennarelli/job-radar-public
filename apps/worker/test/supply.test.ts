import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { supplyReport } from "../src/supply.js";
import { seedUser } from "../src/users.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>, userId = "";
beforeAll(async () => ({ pool, stop } = await startTestDb()), 60_000);
afterAll(async () => stop?.());
beforeEach(async () => {
  await pool.query("truncate runs, digests, matches, posting_extracts, postings, sources, criteria, profiles, users restart identity cascade");
  await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
  const { readFileSync } = await import("node:fs");
  userId = await seedUser(pool, { email: "u@test.example", timezone: "America/Chicago", plan: "free", resumeText: "l1", parsedProfile: {}, criteria: JSON.parse(readFileSync(new URL("../../../data/fixtures/engine_criteria.json", import.meta.url), "utf8")) });
});
const add = async (i: number, o: { cat?: string; fit?: string; pass?: boolean; status?: string; daysAgo?: number; delivered?: boolean; closed?: boolean } = {}) => {
  const id = `greenhouse:a:${i}`;
  await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key, first_seen, closed_at) values ($1,1,'Co','T','Dallas','https://x/'||$1,'d',$1, now() - ($2 || ' days')::interval, $3)", [id, String(o.daysAgo ?? 0), o.closed ? new Date() : null]);
  await pool.query("insert into matches (user_id, posting_id, status, verify_result, filter_pass, delivered_at) values ($1,$2,$3,$4,$5,$6)", [userId, id, o.status ?? "new", JSON.stringify({ category: o.cat ?? "Supply Chain Planning", category_fit: o.fit ?? "core", fit: 70, requirements: [] }), o.pass ?? true, o.delivered ? new Date() : null]);
};

describe("supply report (SQL only)", () => {
  it("counts the eligible pool by category, split delivered / not, and new eligible postings per day for 14 days", async () => {
    await add(1, { daysAgo: 0 }); await add(2, { daysAgo: 0 }); await add(3, { cat: "Operations Consulting", daysAgo: 2, delivered: true }); await add(4, { cat: "Operations Consulting", daysAgo: 20 });
    // not eligible: filtered out, category_fit none, other category, applied, closed
    await add(5, { pass: false }); await add(6, { fit: "none" }); await add(7, { cat: "other" }); await add(8, { status: "applied" }); await add(9, { closed: true });
    await add(10, { status: "interested", daysAgo: 1 });
    const r = await supplyReport(pool, "u@test.example");
    expect(r.total).toBe(5);
    expect(r.pool).toEqual(expect.arrayContaining([{ category: "Supply Chain Planning", eligible: 3, delivered: 0, undelivered: 3 }, { category: "Operations Consulting", eligible: 2, delivered: 1, undelivered: 1 }]));
    expect(r.perDay).toHaveLength(14);
    const by = Object.fromEntries(r.perDay.map((d) => [d.day, d.new_eligible]));
    const sum = r.perDay.reduce((a, d) => a + d.new_eligible, 0);
    expect(sum).toBe(4);                                         // the 20-day-old one is outside the window
    expect(r.perDay.at(-1)!.new_eligible + r.perDay.at(-2)!.new_eligible + r.perDay.at(-3)!.new_eligible).toBeGreaterThanOrEqual(3);
    expect(Object.keys(by)).toHaveLength(14);
  });
});
