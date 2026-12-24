import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CriteriaConfig, isDue, localClock, renderDigest, selectDigest, type EligibleMatch } from "./index.js";

const seed = JSON.parse(readFileSync(new URL("../../../data/fixtures/engine_criteria.json", import.meta.url), "utf8"));
const crit = CriteriaConfig.parse({ ...seed, output: { ...seed.output, min_score: 45 } });       // the older score floor (stage 1 has none: see scoring.test.ts)   // daily_max 15, min_score 45, mix 60/20/20
const m = (id: string, category: string, score: number, o: Partial<EligibleMatch> = {}): EligibleMatch => ({ id, category, score, delivered: false, timesShown: 0, lastShownAt: null, ...o });
const many = (cat: string, n: number, base: number, o: Partial<EligibleMatch> = {}) => Array.from({ length: n }, (_, i) => m(`${cat}${i}`, cat, base - i, o));

describe("selectDigest", () => {
  it("first digest = backfill: top daily_max currently open matches with the category mix", () => {
    const all = [...many("Supply Chain Planning", 12, 80), ...many("Operations Consulting", 10, 90), ...many("Procurement & Sourcing", 10, 85)];
    const s = selectDigest(all, crit);
    expect(s.firstDigest).toBe(true);
    expect(s.items).toHaveLength(10);
    expect(s.items.every((i) => i.label === "new")).toBe(true);
    expect(s.items.filter((i) => i.id.startsWith("Supply Chain Planning"))).toHaveLength(5);
  });
  it("daily: only undelivered matches count as new", () => {
    const all = [...many("Supply Chain Planning", 3, 80, { delivered: true, timesShown: 1 }), m("fresh1", "Supply Chain Planning", 70), m("fresh2", "Operations Consulting", 60)];
    const s = selectDigest(all, crit);
    expect(s.firstDigest).toBe(false);
    expect(s.items.filter((i) => i.label === "new").map((i) => i.id).sort()).toEqual(["fresh1", "fresh2"]);
    expect(s.newCount).toBe(2);
  });
  it("New for you = the new ones (capped at daily_max); Still open = at most 3 earlier ones, least recently shown first, never under New", () => {
    const t = (d: number) => new Date(2026, 9, d);
    const all = [m("fresh1", "Supply Chain Planning", 70), ...many("Supply Chain Planning", 5, 90, { delivered: true, timesShown: 2 }).map((x, i) => ({ ...x, lastShownAt: t(10 - i) }))];
    const s = selectDigest(all, crit);
    expect(s.items.map((i) => i.label)).toEqual(["new", "still_open", "still_open", "still_open"]);
    expect(s.items[0]!.id).toBe("fresh1");
    expect(s.items.slice(1).map((i) => i.id)).toEqual(["Supply Chain Planning4", "Supply Chain Planning3", "Supply Chain Planning2"]);      // oldest lastShownAt first
    expect(s.stillOpenCount).toBe(3);
    // a delivered match is never "new", however well it scores
    expect(s.items.filter((i) => i.label === "new").every((i) => !all.find((x) => x.id === i.id)!.delivered)).toBe(true);
  });
  it("many new: New fills daily_max first, so no Still open fits; total never exceeds daily_max", () => {
    const all = [...many("Supply Chain Planning", 20, 80), ...many("Operations Consulting", 5, 90, { delivered: true, lastShownAt: new Date("2026-10-01") })];
    const s = selectDigest(all, crit);
    expect(s.newCount).toBe(10);
    expect(s.stillOpenCount).toBe(0);
    expect(s.items).toHaveLength(10);
    const s2 = selectDigest([...many("Supply Chain Planning", 8, 80), ...many("Operations Consulting", 5, 90, { delivered: true, lastShownAt: new Date("2026-10-01") })], crit);
    expect([s2.newCount, s2.stillOpenCount, s2.items.length]).toEqual([8, 2, 10]);   // only the remaining slots
    const s3 = selectDigest([...many("Supply Chain Planning", 3, 80), ...many("Operations Consulting", 5, 90, { delivered: true, lastShownAt: new Date("2026-10-01") })], crit);
    expect([s3.newCount, s3.stillOpenCount]).toEqual([3, 3]);                          // still_open_max still caps
  });
  it("still_open_max is configurable per user", () => {
    const all = many("Supply Chain Planning", 6, 80, { delivered: true, lastShownAt: new Date("2026-10-01") });
    expect(selectDigest(all, { ...crit, output: { ...crit.output, still_open_max: 5 } }).stillOpenCount).toBe(5);
    expect(selectDigest(all, { ...crit, output: { ...crit.output, still_open_max: 0 } }).items).toEqual([]);
  });
  it("still-open ties prefer the least recently shown", () => {
    const old = new Date("2026-10-01"), recent = new Date("2026-10-20");
    const all = [m("a", "Supply Chain Planning", 70, { delivered: true, lastShownAt: recent }), m("b", "Supply Chain Planning", 70, { delivered: true, lastShownAt: old })];
    expect(selectDigest(all, crit).items.map((i) => i.id)).toEqual(["b", "a"]);
  });
  it("a no-new day is never skipped: it carries the still-open list (or nothing)", () => {
    expect(selectDigest([], crit)).toMatchObject({ skip: false, items: [], newCount: 0 });
    expect(selectDigest([m("low", "Supply Chain Planning", 10)], crit).skip).toBe(false);
    expect(selectDigest(many("Supply Chain Planning", 2, 80, { delivered: true, timesShown: 9 }), crit, { stillOpenMaxShows: 3 })).toMatchObject({ skip: false, items: [] });
    expect(selectDigest(many("Supply Chain Planning", 2, 80, { delivered: true }), crit).items.every((i) => i.label === "still_open")).toBe(true);
  });
  it("first digest never mixes in still-open items", () => {
    expect(selectDigest([m("x", "Supply Chain Planning", 60)], crit).items).toEqual([{ id: "x", label: "new" }]);
  });
  it("still_open_max_shows caps repeats when configured", () => {
    const all = [...many("Supply Chain Planning", 3, 90, { delivered: true, timesShown: 3 }), ...many("Operations Consulting", 2, 60, { delivered: true, timesShown: 1 })];
    const ids = selectDigest(all, crit, { stillOpenMaxShows: 3 }).items.map((i) => i.id);
    expect(ids).toEqual(["Operations Consulting0", "Operations Consulting1"]);
  });
});

describe("scheduling", () => {
  const o = { deliver_at: "07:00", timezone: "America/Chicago" };
  it("localClock honours the timezone (and DST)", () => {
    expect(localClock(new Date("2026-10-25T12:00:00Z"), "America/Chicago")).toEqual({ date: "2026-10-25", minutes: 7 * 60 });   // CDT = UTC-5
    expect(localClock(new Date("2026-11-02T12:00:00Z"), "America/Chicago")).toEqual({ date: "2026-11-02", minutes: 6 * 60 });   // CST = UTC-6
  });
  it("due at/after deliver_at local, once per local date", () => {
    expect(isDue(new Date("2026-10-25T11:59:00Z"), o, new Set()).due).toBe(false);
    expect(isDue(new Date("2026-10-25T12:00:00Z"), o, new Set()).due).toBe(true);
    expect(isDue(new Date("2026-10-25T16:00:00Z"), o, new Set()).due).toBe(true);          // late runner still sends the same day
    expect(isDue(new Date("2026-10-25T16:00:00Z"), o, new Set(["2026-10-25"])).due).toBe(false);
    expect(isDue(new Date("2026-10-26T04:00:00Z"), o, new Set(["2026-10-25"])).due).toBe(false);   // 11pm previous local day
  });
  it("send window: nothing goes out 21:00-06:00 local, even when the day's digest is still owed", () => {
    const o = { deliver_at: "07:00", timezone: "America/Chicago" };
    expect(isDue(new Date("2026-10-26T01:59:00Z"), o, new Set())).toMatchObject({ due: true, quiet: false });   // 20:59 CDT
    expect(isDue(new Date("2026-10-26T02:00:00Z"), o, new Set())).toMatchObject({ due: false, quiet: true });   // 21:00 CDT
    expect(isDue(new Date("2026-10-26T10:59:00Z"), o, new Set()).quiet).toBe(true);                           // 05:59 CDT
    expect(isDue(new Date("2026-10-26T11:00:00Z"), o, new Set()).quiet).toBe(false);                          // 06:00 CDT (not yet 07:00: not due)
    expect(isDue(new Date("2026-10-26T11:00:00Z"), o, new Set()).due).toBe(false);
    expect(isDue(new Date("2026-10-26T03:00:00Z"), { deliver_at: "05:00", timezone: "America/Chicago" }, new Set()).due).toBe(false);
  });
});

describe("digest rendering of labels", () => {
  const item = (label: "new" | "still_open") => ({ postingId: label, url: `https://real.test/${label}`, company: "A", title: label, office: "Chicago", pay: "$100K–$120K", summary: "One sentence.", required: { total: 4, met: 3, missing: ["CPA (partly)"] }, limited: null, label });
  const render = (items: ReturnType<typeof item>[], firstDigest = false) => renderDigest({ userEmail: "x@y.test", dateLabel: "Oct 25", items, summary: null, firstDigest, unsubscribeUrl: "https://u.test/x", closedSince: 2 });
  it("subject counts new and still open; still-open items are labelled and grouped", () => {
    const d = render([item("new"), item("still_open")]);
    expect(d.subject).toBe("Job Radar — Oct 25 — 1 new, 1 still open");
    expect(d.html).toContain("Still open</h3>");
    expect(d.text).toContain("--- STILL OPEN ---");
    expect(d.text).toContain("A — still_open [Still open]");
    expect(d.text).toContain("2 job(s) from earlier digests closed since yesterday.");
    expect(d.html + d.text).toContain("https://u.test/x");
  });
  it("first digest subject says 'to start'", () => {
    expect(render([item("new")], true).subject).toBe("Job Radar — Oct 25 — 1 to start");
  });
});
