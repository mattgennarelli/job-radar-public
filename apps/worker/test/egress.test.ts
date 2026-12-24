import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { egress, resetEgress, setEgressStage, slimFacts } from "../src/db.js";
import { cycleStart, nonEssentialAllowed, projectCycle, recordEgress, EGRESS } from "../src/egress.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>;
beforeAll(async () => { ({ pool, stop } = await startTestDb()); }, 60_000);
afterAll(async () => { await stop?.(); });
beforeEach(async () => { await pool.query("truncate egress_log, alerts_sent"); resetEgress(); });

describe("egress guard", () => {
  it("billing cycle starts on the 26th", () => {
    expect(cycleStart(new Date("2026-11-23T10:00:00Z"), 26).toISOString()).toBe("2026-10-26T00:00:00.000Z");
    expect(cycleStart(new Date("2026-11-26T00:00:01Z"), 26).toISOString()).toBe("2026-11-26T00:00:00.000Z");
    expect(cycleStart(new Date("2027-01-05T00:00:00Z"), 26).toISOString()).toBe("2026-12-26T00:00:00.000Z");
  });
  it("projection is linear in days elapsed; none in the first day", () => {
    const now = new Date("2026-11-11T00:00:00Z");           // 15 days into the cycle
    expect(projectCycle(1e9, now, new Date("2026-10-27T00:00:00Z"))).toBeCloseTo(2e9);
    expect(projectCycle(1e9, new Date("2026-10-27T05:00:00Z"), new Date("2026-10-27T00:00:00Z"))).toBeNull();
  });
  it("slim facts drop requirement text and carry the years it states", async () => {
    const f = { yoe_min: 2, requirements: [{ text: "At least 2 years for Senior Associate", type: "required", kind: "skill" }, { text: "At least 5 years for Consultant", type: "required", kind: "skill" }, { text: "10 years of leadership", type: "preferred", kind: "soft" }] };
    const r = (await pool.query(`select ${slimFacts("e")} s from (select $1::jsonb facts) e`, [JSON.stringify(f)])).rows[0].s;
    expect(r.requirements).toEqual([]);
    expect(r.yoe_text).toBe(5);
    expect(r.yoe_min).toBe(2);
  });
  it("meters stage bytes, logs the run, alerts once on a heavy run, and holds non-essential work past the hard stop", async () => {
    const alerts: string[] = [];
    const alert = async (s: string) => void alerts.push(s);
    setEgressStage("match"); egress.total = 300e6; egress.byStage = { match: 300e6 };
    const r = await recordEgress(pool, "daily", alert, new Date("2026-11-27T12:00:00Z"));
    expect(r.runMb).toBe(300);
    await recordEgress(pool, "daily", alert, new Date("2026-11-27T12:00:00Z"));
    expect(alerts.filter((a) => /one daily run pulled/.test(a))).toHaveLength(1);            // once per day
    expect((await nonEssentialAllowed(pool, new Date("2026-11-27T13:00:00Z"))).ok).toBe(true);
    await pool.query("insert into egress_log (kind, bytes, at) values ('daily', $1, '2026-11-28')", [EGRESS.hardStopBytes + 1e6]);
    const g = await nonEssentialAllowed(pool, new Date("2026-11-29T00:00:00Z"));
    expect(g.ok).toBe(false);
  });
  it("pace alert: a cycle projected over 4 GB", async () => {
    const alerts: string[] = [];
    await pool.query("insert into egress_log (kind, bytes, at) values ('daily', 400e6, '2026-11-27'), ('daily', 400e6, '2026-11-28')");
    egress.total = 10e6;
    await recordEgress(pool, "deliver", async (s) => void alerts.push(s), new Date("2026-11-29T00:00:00Z"));     // ~810 MB in 3 days -> ~8 GB / 30 days
    expect(alerts.some((a) => /on pace/.test(a))).toBe(true);
  });
});
