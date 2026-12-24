import { describe, expect, it } from "vitest";
import { CriteriaConfig, checkVerify, checkedRequiredShare, dealbreaker, eligibility, levelFitFromFacts, rankScore, requiredShare, scoreV2, selectDigest, smoothedRequiredShare, pickDaily, recencyFactor } from "./index.js";
import localSeed from "../../../data/fixtures/engine_criteria.json" with { type: "json" };

const crit = CriteriaConfig.parse(localSeed);
const facts: any = { seniority: "unknown", employment_type: "full_time", yoe_min: null, yoe_max: null, locations: [], workplace: "onsite", remote_scope: null, pay_min: null, pay_max: null, pay_period: null, pay_currency: null, deadline: null, requirements: [] };
const R = (status: string, o: object = {}) => ({ text: "x", type: "required" as const, kind: "skill", status: status as never, ...o });
const now = new Date("2026-11-23T12:00:00Z");
const base = { fit: 70, company: "Acme", category: "Supply Chain Planning", facts, reqs: [R("met"), R("met")], posted: "Posted 3 Days Ago", anchor: now, now };
const sc = (o: object = {}) => scoreV2(crit, { ...base, ...o } as never);

describe("stage-1 eligibility", () => {
  it("removes min_score: the seed no longer sets it and fit gates nothing", () => {
    expect((localSeed as any).output.min_score).toBeUndefined();
    expect(sc({ fit: 1 }).eligible).toBe(true);
  });
  it("category_fit none is out; adjacent / core are in", () => {
    expect(sc({ category_fit: "none" })).toMatchObject({ eligible: false, reason: "category_none" });
    expect(sc({ category_fit: "adjacent" }).eligible).toBe(true);
  });
  it("needs at least half of required met (met=1, partial=0.5)", () => {
    expect(sc({ reqs: [R("met"), R("not_met")] }).eligible).toBe(true);                          // exactly 0.5
    expect(sc({ reqs: [R("partial"), R("not_met")] })).toMatchObject({ eligible: false, reason: "required_share" });
    expect(sc({ reqs: [] }).eligible).toBe(true);                                                  // none listed: not judged on share
  });
  it("a ❌ on a license / certification / language / clearance / years beyond the cut is a dealbreaker; other ❌ are not", () => {
    expect(dealbreaker([R("not_met", { text: "Series 7 and 63 licenses required", kind: "license" })])).toMatch(/Series 7/);
    expect(dealbreaker([R("not_met", { text: "Fluent in German", kind: "skill" })])).toMatch(/German/);
    expect(dealbreaker([R("not_met", { text: "Active TS/SCI clearance", kind: "other" })])).toBeTruthy();
    expect(dealbreaker([R("not_met", { text: "5+ years of experience", kind: "yoe" })], { maxYoe: 3 })).toMatch(/5\+/);
    expect(dealbreaker([R("not_met", { text: "2+ years of experience", kind: "yoe" })], { maxYoe: 3 })).toBeNull();
    expect(dealbreaker([R("not_met", { text: "Advanced Excel modeling", kind: "skill" }), R("partial", { text: "CPA license", kind: "license" })])).toBeNull();
    expect(sc({ reqs: [R("met"), R("met"), R("met"), R("not_met", { text: "FINRA Series 79 license", kind: "license" })] })).toMatchObject({ eligible: false, reason: "dealbreaker" });
  });
  it("older than max_age_days is excluded", () => {
    expect(eligibility(crit, { ...base, category_fit: "core", posted: "Posted 200 Days Ago" } as never)).toMatchObject({ ok: false, reason: "too_old" });
  });
});

describe("stage-1 score", () => {
  it("category adjacent x0.7, level stretch x0.8, over x0.5 (defaults)", () => {
    const core = sc({ category_fit: "core", level_fit: "match" }).score;
    expect(sc({ category_fit: "adjacent" }).score / core).toBeCloseTo(0.7, 1);
    expect(sc({ level_fit: "stretch" }).score / core).toBeCloseTo(0.8, 1);
    expect(sc({ level_fit: "over" }).score / core).toBeCloseTo(0.5, 1);
  });
  it("required share is the main weight, preferred small", () => {
    const full = sc({ reqs: [R("met"), R("met")] }).score, half = sc({ reqs: [R("met"), R("not_met")] }).score;
    expect(half).toBeLessThan(full);
    const pref = sc({ reqs: [R("met"), R("met"), R("met", { type: "preferred" })] }).score, noPref = sc({ reqs: [R("met"), R("met"), R("not_met", { type: "preferred" })] }).score;
    expect(pref - noPref).toBeLessThan(full - half);                                              // preferred moves the score less than required
    expect(sc({ reqs: [R("met"), R("met"), R("not_met", { type: "preferred" })] }).parts.pref_share).toBe(0);
  });
  it("recency: half-life decay 0.5^(age/60), x1.1 boost up to 7 days, half_life_days per user", () => {
    const fresh = sc({ posted: "Posted Today" }).parts;
    expect(fresh.recency).toBe(1.1);
    expect(sc({ posted: "Posted 3 Days Ago" }).parts.recency).toBeCloseTo(1.1 * Math.pow(0.5, 3 / 60), 3);
    expect(sc({ posted: "Posted 60 Days Ago" }).parts.recency).toBe(0.5);
    expect(sc({ posted: "Posted 120 Days Ago" }).parts.recency).toBe(0.25);
    const s30 = sc({ posted: "Posted 30 Days Ago" }).score, s90 = sc({ posted: "Posted 90 Days Ago" }).score;
    expect(s90 / s30).toBeCloseTo(0.5, 2);                                                      // every 60 days halves the score
    const slow = CriteriaConfig.parse({ ...localSeed, rank: { ...(localSeed as any).rank, scoring: { ...((localSeed as any).rank?.scoring ?? {}), recency: { half_life_days: 120 } } } });
    expect(scoreV2(slow, { ...base, posted: "Posted 120 Days Ago" } as never).parts.recency).toBe(0.5);
    expect(recencyFactor(null, { boost_days: 7, boost: 1.1, half_life_days: 60 })).toBe(1);   // unknown age: neutral
  });
  it("deadline within 14 days boosts; a far deadline does not", () => {
    const plain = sc({ posted: "Posted 30 Days Ago" }).score;
    expect(sc({ posted: "Posted 30 Days Ago", facts: { ...facts, deadline: "2026-12-01" } }).score / plain).toBeCloseTo(1.1, 1);
    expect(sc({ posted: "Posted 30 Days Ago", facts: { ...facts, deadline: "2027-03-01" } }).score).toBe(plain);
  });
  it("fit is a tiebreak only: it never outweighs a real difference, but orders equals", () => {
    expect(sc({ fit: 99, reqs: [R("met"), R("not_met")] }).score).toBeLessThan(sc({ fit: 1, reqs: [R("met"), R("met")] }).score);
    expect(sc({ fit: 80 }).score).toBeGreaterThan(sc({ fit: 60 }).score);
  });
  it("the similarity feature exists with weight 0: a value changes nothing until a weight is set", () => {
    expect(sc({ similarity: 0.9 }).score).toBe(sc({ similarity: 0.1 }).score);
    const w = CriteriaConfig.parse({ ...localSeed, rank: { ...(localSeed as any).rank, scoring: { weights: { similarity: 0.5 } } } });
    expect(scoreV2(w, { ...base, similarity: 1 } as never).score).toBeGreaterThan(scoreV2(w, { ...base, similarity: 0 } as never).score);
  });
  it("rankScore dispatches to stage 1 by default and to the older ranking when scoring is null", () => {
    expect(rankScore(crit, { ...base } as never).parts).toBeTruthy();
    expect(rankScore(crit, { ...base } as never).tier).toBeNull();                     // no tier in stage 1
    expect(rankScore({ ...crit, rank: { ...crit.rank, scoring: null } } as never, { ...base } as never).parts).toBeUndefined();
  });
  it("results stored before the new fields read as core / match", () => {
    const v = checkVerify({ category: "Supply Chain Planning", fit: 70, role_summary: "s", why_fit: "w", requirements: [] } as never, facts, "BS", crit.categories);
    expect(v).toMatchObject({ category_fit: "core", level_fit: "match" });
    expect(checkVerify({ category: "other", category_fit: "core", level_fit: "match", fit: 10, role_summary: "s", why_fit: "w", requirements: [] } as never, facts, "BS", crit.categories).category_fit).toBe("none");
  });
});

describe("stage-1 digest", () => {
  it("top daily_max by score, no score floor", () => {
    const items = Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, category: "Supply Chain Planning", company: `Co${i}`, score: 10 + i, delivered: false, timesShown: 0, lastShownAt: null, preRanked: true }));
    const sel = selectDigest(items, { ...crit, category_mode: { type: "weight", weights: {} }, output: { ...crit.output, daily_max: 3 } } as never, { noFloor: true });
    expect(sel.items.map((x) => x.id)).toEqual(["p5", "p4", "p3"]);
  });
});

describe("level_fit in code when facts exist", () => {
  const hardLocal = crit.hard;                                   // levels_requested: entry, analyst, associate, senior_associate
  const hardAnywhere = { ...crit.hard, levels_requested: undefined } as any;
  const f = (o: object) => ({ ...facts, ...o });
  it("seniority against the requested levels: at or below = match, one above = stretch, two above = over", () => {
    expect(levelFitFromFacts(hardLocal, f({ seniority: "associate" }), "Associate", 1.9)).toBe("match");
    expect(levelFitFromFacts(hardLocal, f({ seniority: "senior_associate" }), "Senior Associate", 1.9)).toBe("match");
    expect(levelFitFromFacts(hardLocal, f({ seniority: "manager" }), "Finance Manager", 4)).toBe("stretch");           // (a manager implies 5 years: fine at 4)
    expect(levelFitFromFacts(hardLocal, f({ seniority: "director" }), "Director", 1.9)).toBe("over");
  });
  it("without requested levels the user's YOE sets the level (1.5 years = associate)", () => {
    expect(levelFitFromFacts(hardAnywhere, f({ seniority: "analyst" }), "Analyst", 1.5)).toBe("match");
    expect(levelFitFromFacts(hardAnywhere, f({ seniority: "senior_associate" }), "Finance Associate II", 1.5)).toBe("stretch");
    expect(levelFitFromFacts(hardAnywhere, f({ seniority: "senior_ic" }), "Senior Engineer", 1.5)).toBe("over");
  });
  it("stated years against YOE: <= 1 above = match, <= 2 = stretch, more = over; the worse of seniority and years wins", () => {
    expect(levelFitFromFacts(hardLocal, f({ yoe_min: 2 }), "Analyst", 1.9)).toBe("match");
    expect(levelFitFromFacts(hardLocal, f({ yoe_min: 3 }), "Analyst", 1.9)).toBe("stretch");
    expect(levelFitFromFacts(hardLocal, f({ yoe_min: 5 }), "Analyst", 1.9)).toBe("over");
    expect(levelFitFromFacts(hardLocal, f({ seniority: "associate", yoe_min: 5 }), "Associate", 1.9)).toBe("over");
  });
  it("title-implied years apply, except for a Senior Associate-grade title for a user who asked for that level", () => {
    expect(levelFitFromFacts(hardAnywhere, f({}), "Senior Consultant", 1.5)).toBe("over");                  // 'Senior' implies 4 years
    expect(levelFitFromFacts(hardLocal, f({ seniority: "senior_associate" }), "Business Valuation, Senior Associate", 1.9)).toBe("match");
    expect(levelFitFromFacts(hardAnywhere, f({ seniority: "senior_associate" }), "Business Valuation, Senior Associate", 1.5)).toBe("over");
  });
  it("null (model decides) when the posting has no seniority and no years", () => {
    expect(levelFitFromFacts(hardLocal, f({}), "Credit Specialist", 1.9)).toBeNull();
  });
  it("the score uses code when facts exist and the model's level_fit only otherwise, and says which", () => {
    const code = sc({ facts: f({ seniority: "associate" }), level_fit: "over", candidateYoe: 1.9, title: "Associate" });
    expect(code.parts).toMatchObject({ level_source: "code", level_fit: "match" });
    const model = sc({ level_fit: "over", candidateYoe: 1.9, title: "Credit Specialist" });
    expect(model.parts).toMatchObject({ level_source: "model", level_fit: "over" });
  });
});

describe("❓ handling", () => {
  const BMO = [R("met"), R("partial"), R("unclear"), R("unclear"), R("not_met"), R("unclear"), R("unclear")];
  it("eligibility leaves ❓ out of the denominator; the score and display still count it as not met", () => {
    expect(checkedRequiredShare(BMO)).toBeCloseTo(2.5 / 5);                                     // smoothed (met + .5 partial + 1) / (n + 2): 50%, eligible
    expect(requiredShare(BMO)).toBeCloseTo(1.5 / 7);                                            // raw, still what the legacy gate uses
    expect(eligibility(crit, { ...base, reqs: BMO, category_fit: "core" } as never)).toEqual({ ok: true });
    expect(sc({ reqs: BMO }).parts.req_share).toBeCloseTo(2.5 / 9);                              // the score smooths too, ❓ counted as not met
  });
  it("a posting where nothing could be checked is not cut for it", () => {
    expect(checkedRequiredShare([R("unclear"), R("unclear")])).toBeNull();
    expect(sc({ reqs: [R("unclear"), R("unclear")] }).eligible).toBe(true);
  });
  it("a real shortfall among the checked items still cuts", () => {
    expect(sc({ reqs: [R("met"), R("not_met"), R("not_met"), R("unclear")] })).toMatchObject({ eligible: false, reason: "required_share" });
  });
});

describe("smoothing and the mix quota floor", () => {
  it("one lucky item no longer reads as 100%: 1 of 1 -> 2/3, 0 of 1 -> 1/3, 3 of 3 -> 0.8", () => {
    expect(smoothedRequiredShare([R("met")])).toBeCloseTo(2 / 3);
    expect(smoothedRequiredShare([R("not_met")])).toBeCloseTo(1 / 3);
    expect(smoothedRequiredShare([R("met"), R("met"), R("met")])).toBeCloseTo(0.8);
    expect(smoothedRequiredShare([])).toBeNull();
  });
  it("a reserved category slot is filled only by an item scoring >= half the day's top; otherwise the best remaining takes it", () => {
    const items = [{ id: "a", category: "A", score: 80 }, { id: "b", category: "A", score: 70 }, { id: "c", category: "B", score: 30 }, { id: "d", category: "A", score: 60 }];
    const mode = { type: "mix", shares: { A: 0.5, B: 0.5 } } as never;
    expect(pickDaily(items, mode, 2, 0, { preRanked: true }).map((x) => x.id)).toContain("c");                 // no floor: B's slot goes to c
    expect(pickDaily(items, mode, 2, 0, { preRanked: true, quotaFloor: 0.5 }).map((x) => x.id)).toEqual(["a", "b"]);   // c is 30 < 40: slot goes to the best remaining
  });
});
