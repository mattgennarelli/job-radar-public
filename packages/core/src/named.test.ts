import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { adjustSeniority, applyHardFilters, assertUrlsFromPostings, collapseTitle, summarizeRequirements, withSoftKinds, CriteriaConfig, finalScore, multipliers, pickDaily, renderDigest, checkVerify, numberProfile, type PostingFacts } from "./index.js";

const local = CriteriaConfig.parse(JSON.parse(readFileSync(new URL("../../../data/fixtures/engine_criteria.json", import.meta.url), "utf8")));

const base: PostingFacts = {
  seniority: "analyst", employment_type: "full_time", yoe_min: null, yoe_max: null, pay_min: null, pay_max: null, pay_period: null, pay_currency: "USD", deadline: null,
  locations: [{ city: "Dallas", state: "TX", country: "US" }], workplace: "onsite", remote_scope: null, start_date: null,
  function_tags: ["demand_planning"], requirements: [],
};
const run = (over: Partial<PostingFacts>, hard = local.hard) => applyHardFilters(hard, { title: "Analyst", company: "Acme", facts: { ...base, ...over } });
const reason = (r: ReturnType<typeof run>) => (r.pass ? "pass" : r.reason);

describe("local", () => {
  it("remote role based outside Dallas -> excluded", () => {
    expect(reason(run({ workplace: "remote", remote_scope: "country", locations: [] }))).toBe("location");
    expect(reason(run({ workplace: "remote", remote_scope: "tied_to_location", locations: [{ city: "Denver", state: "CO", country: "US" }] }))).toBe("location");
  });
  it("Dallas remote role -> kept", () => {
    expect(reason(run({ workplace: "remote", remote_scope: "tied_to_location" }))).toBe("pass");
  });
  it("multi-office posting that includes Dallas -> kept", () => {
    expect(reason(run({ locations: [{ city: "Denver", state: "CO", country: "US" }, { city: "Dallas", state: "TX", country: "US" }] }))).toBe("pass");
  });
  it("MD title -> kept at 0.7x", () => {
    expect(reason(run({ seniority: "md_partner" }))).toBe("pass");
    expect(multipliers(local.rank, { company: "X", facts: { ...base, seniority: "md_partner" }, reqs: [] }).seniority).toBe(0.7);
    expect(multipliers(local.rank, { company: "X", facts: { ...base, seniority: "analyst" }, reqs: [] }).seniority).toBe(1);
  });
  it("intern -> excluded", () => expect(reason(run({ seniority: "intern" }))).toBe("seniority"));
  it("internship employment type -> excluded", () => expect(reason(run({ employment_type: "internship" }))).toBe("employment_type"));
  it("pay $40-48k -> excluded; hourly annualized; pay not stated -> kept and flagged", () => {
    expect(reason(run({ pay_min: 40000, pay_max: 48000, pay_period: "year" }))).toBe("pay_below_floor");
    expect(reason(run({ pay_min: 15, pay_max: 22, pay_period: "hour" }))).toBe("pay_below_floor");
    const r = run({});
    expect(r.pass && r.flags).toContain("pay_not_stated");
  });
  it('"5+ years" -> excluded; "4-6 years" -> kept; none -> kept', () => {
    expect(reason(run({ yoe_min: 5, yoe_max: null }))).toBe("yoe_too_high");
    expect(reason(run({ yoe_min: 4, yoe_max: 6 }))).toBe("pass");
    expect(reason(run({ yoe_min: null }))).toBe("pass");
  });
  it("autumn-2027 start -> 0.7x; spring -> 1.0; unknown -> 1.0", () => {
    const m = (earliest: string | null) => multipliers(local.rank, { company: "X", facts: { ...base, start_date: earliest ? { text: "t", earliest } : null }, reqs: [] }).start;
    expect(m("2027-10-01")).toBe(0.7);
    expect(m("2027-03-01")).toBe(1);
    expect(m(null)).toBe(1);
  });
  it("pay multiplier: in target 1.0, not stated 0.97, below target 0.85", () => {
    const w = (over: Partial<PostingFacts>) => multipliers(local.rank, { company: "X", facts: { ...base, ...over }, reqs: [] }).pay;
    expect(w({ pay_min: 62000, pay_max: 72000, pay_period: "year" })).toBe(1);
    expect(w({})).toBe(0.97);
    expect(w({ pay_min: 54000, pay_max: 58000, pay_period: "year" })).toBe(0.85);
  });
  it("missing required: 0.8 per not_met, floored at 0.4", () => {
    const reqs = (n: number) => Array.from({ length: n }, () => ({ type: "required" as const, status: "not_met" as const }));
    expect(multipliers(local.rank, { company: "X", facts: base, reqs: reqs(1) }).missing).toBeCloseTo(0.8);
    expect(multipliers(local.rank, { company: "X", facts: base, reqs: reqs(20) }).missing).toBe(0.4);
  });
  it("daily list of 15 with >=8 planning roles when available; leftovers fill from best remaining", () => {
    const mk = (cat: string, n: number, base0: number) => Array.from({ length: n }, (_, i) => ({ id: `${cat}${i}`, category: cat, score: base0 - i }));
    const items = [...mk("Supply Chain Planning", 12, 90), ...mk("Procurement & Sourcing", 10, 95), ...mk("Operations Consulting", 10, 94)];
    const got = pickDaily(items, local.category_mode, 15, 55);
    expect(got).toHaveLength(15);
    expect(got.filter((x) => x.category === "Supply Chain Planning").length).toBe(8);
    // only 2 planning roles available -> leftover slots go to the best remaining
    const few = pickDaily([...mk("Supply Chain Planning", 2, 90), ...mk("Operations Consulting", 20, 80)], local.category_mode, 15, 55);
    expect(few).toHaveLength(15);
    expect(few.filter((x) => x.category === "Supply Chain Planning")).toHaveLength(2);
  });
  it("min_score drops low scores", () => {
    expect(pickDaily([{ id: "a", category: "Supply Chain Planning", score: 50 }], local.category_mode, 15, 55)).toHaveLength(0);
  });
  it("no job without a feed URL: digest assertion rejects any URL not in postings.url", () => {
    const item = { url: "https://made.up/job" };
    expect(() => assertUrlsFromPostings([item], new Set(["https://real.test/1"]))).toThrow(/not from postings.url/);
    expect(() => assertUrlsFromPostings([{ url: "https://real.test/1" }], new Set(["https://real.test/1"]))).not.toThrow();
  });
  it("email is a dated header then the job list: no stats block", () => {
    const d = renderDigest({ userEmail: "f@x.test", dateLabel: "Oct 15", items: [], summary: { lines: ["Scanned 1,430 postings", "41 outside Dallas"] }, firstDigest: false, unsubscribeUrl: "https://u.test" });
    expect(d.html).toContain("Today's search — Oct 15");
    expect(d.text).toContain("Today's search — Oct 15");
    expect(d.text).not.toContain("41 outside Dallas");
    expect(d.html).not.toContain("Scanned");
  });
});

describe("anywhere", () => {
  const anywhere = CriteriaConfig.parse({
    hard: { locations: [], location_mode: "anywhere", locations_excluded: [{ city: "Phoenix", state: "AZ" }, { state: "NV" }, { city: "Portland" }],
      workplace_allowed: ["onsite", "hybrid", "remote"], employment_types: ["full_time"], seniority_excluded: [], pay_floor: null, max_yoe_required: null },
    rank: { location_weights: [{ match: { city: "Austin", state: "TX" }, weight: 1 }, { match: { city: "Denver", state: "CO" }, weight: 1.05 }, { match: { remote: true }, weight: 1 }],
      default_location_weight: 1, company_boost: { Aquarium: 1.2 }, missing_required_penalty: 0.85, missing_required_floor: 0.4 },
    categories: [{ name: "Field Deployment", description: "x" }, { name: "Parks & Museums", description: "y" }],
    category_mode: { type: "weight", weights: { "Field Deployment": 1, "Parks & Museums": 1 } },
    output: { daily_max: 10, min_score: 55, deliver_at: "07:00", timezone: "America/Chicago", channels: ["email"], include_search_summary: true },
  });
  const at = (city: string, state: string): PostingFacts => ({ ...base, locations: [{ city, state, country: "US" }] });
  const f = (facts: PostingFacts) => applyHardFilters(anywhere.hard, { title: "FDE", company: "Co", facts });
  it("Phoenix or Portland role -> excluded; multi-location with an allowed city -> kept", () => {
    expect(f(at("Phoenix", "AZ"))).toMatchObject({ pass: false, reason: "location_excluded" });
    expect(f(at("Portland", "OR"))).toMatchObject({ pass: false, reason: "location_excluded" });
    expect(f(at("Reno", "NV"))).toMatchObject({ pass: false, reason: "location_excluded" });
    expect(f({ ...base, locations: [{ city: "Phoenix", state: "AZ", country: "US" }, { city: "Austin", state: "TX", country: "US" }] }).pass).toBe(true);
    expect(f({ ...base, locations: [], workplace: "remote", remote_scope: "anywhere" }).pass).toBe(true);
  });
  it("Denver ranks just above an identical Austin role", () => {
    const s = (city: string, state: string) => finalScore(80, multipliers(anywhere.rank, { company: "Co", facts: at(city, state), reqs: [] }));
    expect(s("Denver", "CO")).toBeGreaterThan(s("Austin", "TX"));
    expect(s("Denver", "CO") / s("Austin", "TX")).toBeCloseTo(1.05, 1);
  });
  it("a boosted company gets the boost", () => {
    const m = (company: string) => multipliers(anywhere.rank, { company, facts: at("Austin", "TX"), reqs: [] }).total;
    expect(m("City Aquarium") / m("Other Co")).toBeCloseTo(1.2);
  });
  it('category "other" is dropped (pure SWE at a non-AI company)', () => {
    const facts = { ...base, requirements: [] };
    const out = checkVerify({ category: "Pure software", fit: 70, role_summary: "s", why_fit: "w", requirements: [] }, facts, "profile", anywhere.categories);
    expect(out.category).toBe("other");
  });
  it("a met requirement must cite an existing profile line (rendered from the profile), else it becomes unclear; 5+ years shows not_met", () => {
    const profile = "Commissioned building sensors and scripted data checks in Python and SQL.\nB.S., May 2024\n\nField Associate, Sep 2024 - Present";
    const np = numberProfile(profile);
    expect([...np.lines.keys()]).toEqual([1, 2, 3]);                      // blank lines are not numbered
    const facts: PostingFacts = { ...base, requirements: [
      { text: "Sensor commissioning + Python", type: "required", kind: "skill" },
      { text: "PLC programming", type: "required", kind: "skill" },
      { text: "5+ years of experience", type: "required", kind: "yoe" },
      { text: "Python", type: "preferred", kind: "skill" }] };
    const r = checkVerify({ category: "Field Deployment", fit: 80, role_summary: "s", why_fit: "w", requirements: [
      { index: 0, short: "x", status: "met", lines: [1], note: "" },
      { index: 1, short: "x", status: "met", lines: [99], note: "" },                  // cites a line that does not exist
      { index: 2, short: "x", status: "not_met", lines: [3], note: "Dates show about 1 year vs 5+ required" },
      { index: 3, short: "x", status: "met", lines: [], note: "" }] }, facts, profile, anywhere.categories);
    expect(r.requirements.map((x) => x.status)).toEqual(["met", "unclear", "not_met", "unclear"]);
    expect(r.requirements[0]!.cited).toEqual([{ id: 1, text: "Commissioned building sensors and scripted data checks in Python and SQL." }]);
    expect(r.requirements[1]!.downgraded).toMatch(/no valid profile line/);
  });
  it("not_met without a reason is not trusted", () => {
    const facts: PostingFacts = { ...base, requirements: [{ text: "MBA", type: "required", kind: "degree" }] };
    const r = checkVerify({ category: "Supply Chain Planning", fit: 50, role_summary: "s", why_fit: "w", requirements: [{ index: 0, short: "x", status: "not_met", lines: [], note: "" }] }, facts, "BS Logistics", local.categories);
    expect(r.requirements[0]!.status).toBe("unclear");
  });
});

describe("intern shape (§6)", () => {
  it("employment_types internship + no seniority exclusions + no pay floor", () => {
    const hard = { ...local.hard, employment_types: ["internship" as const], seniority_excluded: [], pay_floor: null };
    expect(applyHardFilters(hard, { title: "Intern", company: "X", facts: { ...base, seniority: "intern", employment_type: "internship" } }).pass).toBe(true);
    expect(applyHardFilters(hard, { title: "Analyst", company: "X", facts: { ...base, employment_type: "unknown" } }).pass).toBe(true);   // unknown passes
    expect(applyHardFilters(hard, { title: "Analyst", company: "X", facts: base }).pass).toBe(false);                                           // stated full_time does not
  });
});

describe("digest rendering of limited / empty requirement lists", () => {
  const item = (limited: "snippet" | "none_listed" | null, total = 0) => ({ postingId: "p", url: "https://real.test/1", company: "Acme", title: "Analyst", office: "Chicago", pay: "pay not listed", summary: "Does things.", required: { total, met: 0, missing: [] }, limited });
  const render = (it: ReturnType<typeof item>) => renderDigest({ userEmail: "x@y.test", dateLabel: "Oct 16", items: [it], summary: null, firstDigest: false, unsubscribeUrl: "https://u.test" });
  it("snippet source -> 'Full posting not available', never 0 of 0 required", () => {
    const d = render(item("snippet"));
    expect(d.html).toContain("Full posting not available — open the link");
    expect(d.text).toContain("Full posting not available");
    expect(d.html + d.text).not.toMatch(/0 of 0/);
  });
  it("full text with no listed requirements says so", () => {
    expect(render(item("none_listed")).text).toContain("lists no specific requirements");
  });
});

describe("soft requirements", () => {
  const f = (text: string, kind: "soft" | "skill" = "soft"): PostingFacts => ({ ...base, requirements: [{ text, type: "required", kind }] });
  const localProfile = "Example State University — B.S. Supply Chain Management\nContoso Foods — Planning Analyst";
  it("a soft ✅ from education lines alone is downgraded; from a work line it stands", () => {
    const out = (lines: number[]) => checkVerify({ category: "Supply Chain Planning", fit: 60, role_summary: "s", why_fit: "w", requirements: [{ index: 0, short: "x", status: "met", lines, note: "" }] }, f("Strong communication skills"), localProfile, local.categories).requirements[0]!;
    expect(out([1]).status).toBe("unclear");
    expect(out([1]).downgraded).toMatch(/education/);
    expect(out([2]).status).toBe("met");
  });
  it("old skill-kind requirements with behavioural wording are re-kinded soft; concrete skills are not", () => {
    const k = (t: string) => withSoftKinds(f(t, "skill")).requirements[0]!.kind;
    expect(k("Strong analytical abilities")).toBe("soft");
    expect(k("Excellent communication and teamwork")).toBe("soft");
    expect(k("Proficiency in SQL and Python")).toBe("skill");
    expect(k("Strong accounting and financial analysis skills")).toBe("skill");
  });
  it("soft items never count in X/Y required, never penalize, and render separately", () => {
    const reqs = [
      { text: "CPIM", type: "required", kind: "cert", status: "met", cited: [{ id: 1, text: "CPIM in progress" }], note: "" },
      { text: "Strong communication", type: "required", kind: "soft", status: "not_met", cited: [], note: "no evidence of this" },
    ] as never[];
    expect(summarizeRequirements(reqs as never)).toEqual({ total: 1, met: 1, partial: 0, missing: [] });
    expect(multipliers(local.rank, { company: "X", facts: base, reqs }).missing).toBe(1);
  });
});

describe("collapseTitle", () => {
  const places = new Set(["atlanta", "ga", "new", "york", "ny", "seattle", "wa", "san", "francisco", "ca"]);
  it("strips location parentheticals and suffixes; keeps meaningful ones", () => {
    expect(collapseTitle("Deployed Engineer (Atlanta)", places)).toBe("Deployed Engineer");
    expect(collapseTitle("Deployed Engineer (Seattle)", places)).toBe(collapseTitle("Deployed Engineer (NYC)", places));
    expect(collapseTitle("Deployed Engineer (Early Career-NYC)", places)).toBe("Deployed Engineer (Early Career-NYC)");
    expect(collapseTitle("Software Engineer, Agent (Arabic speaking)", places)).toBe("Software Engineer, Agent (Arabic speaking)");
    expect(collapseTitle("Account Executive - Atlanta, GA", places)).toBe("Account Executive");
    expect(collapseTitle("Analyst, Supply Chain Planning - Remote", places)).toBe("Analyst, Supply Chain Planning");
    expect(collapseTitle("Engineer (Remote)", places)).toBe("Engineer");
  });
});

describe("adjustSeniority", () => {
  it("functional X Manager titles are not people managers; real management stays", () => {
    expect(adjustSeniority("Channel Partner Manager", "manager")).toBe("unknown");
    expect(adjustSeniority("Technical Content Marketing Manager", "manager")).toBe("unknown");
    expect(adjustSeniority("Workplace Experience Manager", "manager")).toBe("unknown");
    expect(adjustSeniority("Senior Marketing Manager", "manager")).toBe("senior_ic");
    expect(adjustSeniority("Engineering Manager, Product", "manager")).toBe("manager");
    expect(adjustSeniority("Tech Lead Manager, AI Evaluations", "manager")).toBe("manager");
    expect(adjustSeniority("Manager, Applied AI Architects", "manager")).toBe("manager");
    expect(adjustSeniority("Senior Manager, Professional Services", "manager")).toBe("manager");
    expect(adjustSeniority("Tax Manager", "manager")).toBe("manager");
    expect(adjustSeniority("Product Marketing Manager", "analyst")).toBe("analyst");
  });
});

import { postedInfo, rankScore, tierOf } from "./index.js";
describe("tiered ranking", () => {
  const crit = { rank: { ...local.rank, scoring: null, tiering: { cutoffs: [1, 0.75, 0.5], deadline_days: 14, boost_days: 7, penalty_days: 30 } }, category_mode: local.category_mode } as never;
  const req = (statuses: ("met" | "partial" | "not_met")[]) => statuses.map((status) => ({ type: "required" as const, status }));
  const now = new Date("2026-11-08T12:00:00Z");
  const r = (o: object) => rankScore(crit, { fit: 70, company: "Acme", category: "x", facts: { ...base, ...((o as { facts?: object }).facts ?? {}) }, reqs: req(["met", "met"]), posted: null, anchor: now, now, ...o } as never);
  it("tier is the primary order regardless of fit", () => {
    expect(r({ fit: 40 }).score).toBeGreaterThan(r({ fit: 99, reqs: req(["met", "partial"]) }).score);          // A beats B
    expect(r({ reqs: req(["met", "met", "met", "not_met"]), fit: 99 }).tier).toBe("B");
    expect(tierOf(0.6, [1, 0.75, 0.5])).toBe("C");
  });
  it("within a tier: deadline soon, then recent, then stale; fit last", () => {
    const soon = r({ facts: { deadline: "2026-11-12" }, posted: "Posted 20 Days Ago" }).score;
    const fresh = r({ posted: "Posted 2 Days Ago", fit: 50 }).score, mid = r({ posted: "Posted 15 Days Ago", fit: 99 }).score, stale = r({ posted: "Posted 30+ Days Ago", fit: 99 }).score;
    expect(soon).toBeGreaterThan(fresh); expect(fresh).toBeGreaterThan(mid); expect(mid).toBeGreaterThan(stale);
  });
  it("posted dates: relative strings become dates, 30+ stays 30+", () => {
    expect(postedInfo("Posted 3 Days Ago", now).label).toBe("Nov 5");
    expect(postedInfo("Posted 30+ Days Ago", now).label).toBe("30+ days");
    expect(postedInfo("2026-10-12T21:50:17Z", now).label).toBe("Oct 12");
  });
});
