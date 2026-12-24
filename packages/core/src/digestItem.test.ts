import { describe, expect, it } from "vitest";
import { pickRepresentative, preferredGeos, firstSentence, groupSimilar, isCitableLine, numberProfile, officeText, payShort, renderDigest, requirementsLine, shortenRequirement, summarizeRequirements, verifySystem, type CheckedReq, type DigestItem } from "./index.js";

const req = (text: string, status: CheckedReq["status"], o: Partial<CheckedReq> = {}): CheckedReq => ({ text, type: "required", kind: "skill", status, cited: [], note: "", ...o });

describe("digest line helpers", () => {
  it("one sentence", () => {
    expect(firstSentence("Does A and B. Also does C.")).toBe("Does A and B.");
    expect(firstSentence("No period here")).toBe("No period here");
  });
  it("office text: preferred city + 'N other offices'; remote; unknown", () => {
    const loc = (city: string, state = "XX") => ({ city, state, country: "US" });
    expect(officeText([loc("Denver"), loc("Chicago", "IL"), ...Array.from({ length: 12 }, (_, i) => loc(`City${i}`))], [{ city: "Chicago", state: "IL" }])).toBe("Chicago + 13 other offices");
    expect(officeText([loc("Chicago", "IL"), loc("Denver")], [{ city: "Chicago" }])).toBe("Chicago + 1 other office");
    expect(officeText([loc("Chicago", "IL")], [])).toBe("Chicago");
    expect(officeText([], [], "remote")).toBe("Remote");
    expect(officeText([], [], "unknown")).toBe("location not listed");
    expect(officeText([loc("Chicago", "IL"), loc("Chicago", "IL")], [])).toBe("Chicago");   // duplicates don't count as offices
  });
  it("country-only / remote entries are not offices", () => {
    const c = (country: string) => ({ city: null, state: null, country });
    expect(officeText([c("TW"), c("CA"), c("US")], [], "remote")).toBe("Remote");
    expect(officeText([c("US"), { city: "Austin", state: "TX", country: "US" }], [], "hybrid")).toBe("Austin");
    expect(officeText([c("US")], [], "unknown")).toBe("US");
  });
  it("pay: short form or 'pay not listed'", () => {
    const f = (o: object) => ({ pay_min: null, pay_max: null, pay_period: null, pay_currency: "USD", locations: [], ...o }) as never;
    expect(payShort(f({}))).toBe("pay not listed");
    expect(payShort(f({ pay_min: 150000, pay_max: 200000, pay_period: "year" }))).toBe("$150K–$200K");
    expect(payShort(f({ pay_min: 175000, pay_max: 175000, pay_period: "year" }))).toBe("$175K");
    expect(payShort(f({ pay_min: 27.31, pay_max: 39.75, pay_period: "hour" }))).toBe("$27.31–$39.75/hr");
  });
  it("short labels: model label wins; otherwise a deterministic shortening", () => {
    expect(shortenRequirement("At least three (3) years of relative experience, ideally in a mid to large size firm")).toBe("3+ yrs experience");
    expect(shortenRequirement("Intermediate modeling and Excel skills")).toBe("modeling and Excel skills");
    expect(shortenRequirement("Strong written communication skills, such as memo drafting")).toBe("written communication skills");
  });
});

describe("pickRepresentative", () => {
  it("links the posting in the user's city even when a copy elsewhere scores slightly higher", () => {
    const m = (id: string, score: number, city: string) => ({ id, score, facts: { locations: [{ city, state: null, country: null }] } });
    expect(pickRepresentative([m("ny", 63, "New York"), m("chi", 62, "Chicago")], [{ city: "Chicago" }]).id).toBe("chi");
    expect(pickRepresentative([m("ny", 63, "New York"), m("la", 62, "Los Angeles")], [{ city: "Chicago" }]).id).toBe("ny");
    expect(pickRepresentative([m("ny", 63, "New York"), m("la", 62, "Los Angeles")], []).id).toBe("ny");
  });
});

describe("preferredGeos", () => {
  it("own locations first, then weighted places by weight (remote weights ignored)", () => {
    const g = preferredGeos({ hard: { locations: [{ city: "Chicago" }] }, rank: { location_weights: [{ match: { city: "New York", state: "NY" }, weight: 1 }, { match: { remote: true }, weight: 1 }, { match: { city: "Los Angeles", state: "CA" }, weight: 1.05 }] } } as never);
    expect(g.map((x) => x.city)).toEqual(["Chicago", "Los Angeles", "New York"]);
  });
});

describe("summarizeRequirements: 'meets X of Y required'", () => {
  it("counts ✅ only; required 🟡 listed as (partly); required ❌ by name; soft/unclear/preferred never listed", () => {
    const s = summarizeRequirements([
      req("Bachelor's degree", "met"), req("Python", "met"),
      req("3+ years of experience", "not_met", { short: "3+ yrs experience" }),
      req("Excel modeling skills", "partial", { short: "Excel modeling" }),
      req("Unknown tool", "unclear"),
      req("MBA", "not_met", { type: "preferred" }),
      req("Strong communication", "not_met", { kind: "soft" }),
    ]);
    expect(s).toEqual({ total: 5, met: 2, partial: 1, missing: ["3+ yrs experience", "Excel modeling (partly)"] });
  });
  it("long missing lists are capped", () => {
    const many = Array.from({ length: 7 }, (_, i) => req(`thing ${i}`, "not_met", { short: `thing ${i}` }));
    expect(summarizeRequirements(many).missing).toEqual(["thing 0", "thing 1", "thing 2", "thing 3", "+3 more"]);
  });
});

describe("similar roles", () => {
  const places = new Set(["chicago", "il", "atlanta", "ga"]);
  const t = (company: string, title: string) => ({ company, title });
  it("only identical normalized titles merge: a qualifier or level word makes a different role", () => {
    const groups = groupSimilar([
      t("Contoso Marine", "Senior - Marine Advisory Services"),
      t("Contoso Marine", "Senior - Marine Advisory Services (Health Care)"),
      t("Contoso Marine, LLP", "Experienced Associate - Marine Advisory Services"),
      t("Fabrikam Marine", "Senior - Marine Advisory Services"),
      t("Contoso Marine", "Senior - Marine Advisory Services"),
    ], places);
    expect(groups.map((g) => g.length).sort()).toEqual([1, 1, 1, 2]);
    expect(groups.find((g) => g.length === 2)!.every((x) => x.title === "Senior - Marine Advisory Services")).toBe(true);
  });
  it("Sierra case: different roles and levels at one company stay separate", () => {
    const titles = ["Agent Engineer", "Agent Engineer, New Grad", "Agent Engineer (Early Career)", "Agent Engineer, Junior", "Senior Agent Engineer", "Account Executive", "Account Executive, Enterprise"];
    expect(groupSimilar(titles.map((x) => t("Sierra", x)), places)).toHaveLength(titles.length);
  });
  it("location-only title variants group too", () => {
    expect(groupSimilar([t("Litware", "Harbor Pilot (Atlanta)"), t("Litware", "Harbor Pilot (Chicago)")], places)).toHaveLength(1);
  });
});

describe("profile hygiene", () => {
  it("placeholder / meta lines are not citable and not shown to the model", () => {
    const profile = "# operator note\nContoso — Associate (current)\nSkills: data analytics (specific tools: TBD)\nYears: per him, a Masters counts as one year\nNote: starter profile\nExample State University — BS Logistics";
    const np = numberProfile(profile);
    expect([...np.lines.values()]).toEqual(["Contoso — Associate (current)", "Example State University — BS Logistics"]);
    expect(isCitableLine("Skills: something TBD")).toBe(false);
    expect(isCitableLine("Built TBD-free systems")).toBe(false);          // conservative: any TBD marker
    const sys = verifySystem(profile, [{ name: "A", description: "d", function_tags: [], enabled: true, tags_source: "manual" as const }], ["MS Logistics counts as 1 year of experience"]);
    expect(sys).not.toMatch(/TBD|per him|operator note|starter/);
    expect(sys).toContain("NOTES FROM THE CANDIDATE");
    expect(sys).toContain("can never be cited");
    expect(sys).toContain("L1: Contoso — Associate (current)");
  });
});

describe("email layout: four lines per job, no scores, no per-requirement lines", () => {
  const item: DigestItem = { postingId: "p1", url: "https://real.test/1", company: "Contoso Marine", title: "Senior - Marine Advisory Services", office: "Chicago + 13 other offices", pay: "$96K–$144K",
    summary: "Senior consultant on hull and mooring surveys.", required: { total: 6, met: 4, missing: ["3+ yrs experience", "Excel modeling (partly)"] }, limited: null,
    similar: [{ title: "Senior - Marine Advisory Services (Health Care)", url: "https://real.test/2" }] };
  const d = renderDigest({ userEmail: "x@y.test", dateLabel: "Oct 25", items: [item], summary: null, firstDigest: false, unsubscribeUrl: "https://u.test" });
  it("several similar roles: first by name, the rest as a count", () => {
    const many = { ...item, similar: Array.from({ length: 7 }, (_, i) => ({ title: `t${i}`, url: `https://real.test/s${i}` })) };
    const t = renderDigest({ userEmail: "x@y.test", dateLabel: "Oct 25", items: [many], summary: null, firstDigest: false, unsubscribeUrl: "https://u.test" }).text;
    expect(t).toContain("Also: t0 https://real.test/s0, +6 more https://real.test/s1");
  });
  it("text block is exactly the four specified lines", () => {
    const lines = d.text.split("\n");
    const i = lines.indexOf("Contoso Marine — Senior - Marine Advisory Services");
    expect(lines.slice(i, i + 4)).toEqual([
      "Contoso Marine — Senior - Marine Advisory Services",
      "Chicago + 13 other offices · $96K–$144K",
      "Senior consultant on hull and mooring surveys.",
      "4 of 6 requirements met · Missing: 3+ yrs experience, Excel modeling (partly) · Apply: https://real.test/1 · Also: Senior - Marine Advisory Services (Health Care) https://real.test/2",
    ]);
  });
  it("no score, category, soft skills, or per-requirement lines; html links Apply and the similar role", () => {
    expect(d.text + d.html).not.toMatch(/score|Soft skills|your resume:|🟡|❌|❓|Supply Chain Planning/i);
    expect(d.html).toContain('href="https://real.test/1"');
    expect(d.html).toContain('href="https://real.test/2"');
    expect(d.html).toContain("Also: <a");
    expect(requirementsLine({ ...item, required: { total: 3, met: 3, missing: [] } })).toBe("3 of 3 requirements met");
  });
});

import { missingShort, officeShort, summarySimilarity } from "./index.js";

describe("compact helpers for the tracker", () => {
  const c = (city: string, state = "XX") => ({ city, state, country: "US" });
  it("officeShort: NYC +6, SF, plain city, Remote, truncation", () => {
    expect(officeShort([c("New York", "NY"), ...Array.from({ length: 6 }, (_, i) => c(`C${i}`))], [{ city: "New York" }])).toBe("NYC +6");
    expect(officeShort([c("San Francisco", "CA")], [])).toBe("SF");
    expect(officeShort([c("Chicago", "IL"), c("Denver")], [{ city: "Chicago" }])).toBe("Chicago +1");
    expect(officeShort([], [], "remote")).toBe("Remote");
    expect(officeShort([], [], "unknown")).toBe("");
    expect(officeShort([c("A Very Long Place Name Indeed")], [])).toBe("A Very Long P…");
  });
  it("missingShort caps at ~60 chars on a word/comma boundary", () => {
    expect(missingShort(["3+ yrs experience", "Excel modeling (partly)"])).toBe("3+ yrs experience, Excel modeling (partly)");
    const long = missingShort(["3+ yrs experience", "Excel financial modeling (partly)", "Underwriting experience (partly)", "Credit documents (partly)"], 60);
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith("…")).toBe(true);
    expect(missingShort([])).toBe("");
  });
});

describe("summarySimilarity + groupSimilar by summary", () => {
  const a = "Work with port crews to install, calibrate and maintain tide gauges across the Proseware harbour network.";
  const b = "Tide gauge technician working with port crews to install, calibrate and maintain tide gauges on the Proseware harbour network.";
  it("same job described twice scores high; different jobs score low", () => {
    expect(summarySimilarity(a, b)).toBeGreaterThan(0.7);
    expect(summarySimilarity(a, "Source and hire engineers for the go-to-market organization at a startup.")).toBeLessThan(0.2);
    expect(summarySimilarity("", a)).toBe(0);
  });
  it("groups only within the same company AND category, and only when the threshold is set", () => {
    const it = (company: string, title: string, category: string, summary: string) => ({ company, title, category, summary });
    const items = [it("Proseware", "Forward Deployed Engineer", "Field Deployment", a), it("Proseware", "AI Inference Engineer", "Field Deployment", b), it("Proseware", "Other Role", "Other Cat", b), it("Acme", "Tide Modelling Technician", "Field Deployment", b)];
    expect(groupSimilar(items, new Set()).map((g) => g.length).sort()).toEqual([1, 1, 1, 1]);                               // off by default
    expect(groupSimilar(items, new Set(), { summaryThreshold: 0.7 }).map((g) => g.length).sort()).toEqual([1, 1, 1, 1]);        // summaries no longer merge different titles
  });
});

describe("pay currency", () => {
  const f = (o: object) => ({ pay_min: null, pay_max: null, pay_period: "year", pay_currency: null, locations: [], ...o }) as never;
  it("renders the currency", () => {
    expect(payShort(f({ pay_min: 150000, pay_max: 315000, pay_currency: "GBP" }))).toBe("£150K–£315K");
    expect(payShort(f({ pay_min: 90000, pay_max: 90000, pay_currency: "EUR" }))).toBe("€90K");
    expect(payShort(f({ pay_min: 90000, pay_max: 120000, pay_currency: "CAD" }))).toBe("CAD 90K–120K");
    expect(payShort(f({ pay_min: 230_000_000, pay_max: 315_000_000, pay_currency: "KRW" }))).toBe("KRW 230M–315M");
    expect(payShort(f({ pay_min: 165000, pay_max: 330000, locations: [{ city: "New York", state: "NY", country: null }] }))).toBe("$165K–$330K");   // old row, US location -> USD
    expect(payShort(f({ pay_min: 90000, pay_max: 120000, locations: [{ city: "London", state: null, country: "UK" }] }))).toBe("90K–120K");      // currency unknown: no symbol
  });
});

import { languageGate, requiredYoe, titleQualifier, matchLabel, groupSimilar as groupSim } from "./index.js";
describe("match-quality round", () => {
  it("implied experience from level when the posting states none", () => {
    expect(requiredYoe({ yoe_min: null, seniority: "senior_ic" })).toEqual({ yoe: 4, implied: true });
    expect(requiredYoe({ yoe_min: null, seniority: "staff_principal_ic" })).toEqual({ yoe: 7, implied: true });
    expect(requiredYoe({ yoe_min: 2, seniority: "staff_principal_ic" })).toEqual({ yoe: 2, implied: false });
    expect(requiredYoe({ yoe_min: null, seniority: "associate" })).toBeNull();
  });
  it("matchLabel: X of Y requirements met, no tier letter", () => {
    expect(matchLabel({ total: 8, met: 3, partial: 3 }, "C")).toBe("3 of 8 requirements met (+3 partly)");
    expect(matchLabel({ total: 4, met: 4, partial: 0 }, "A")).toBe("4 of 4 requirements met");
  });
  it("language / non-US work-right requirements are not met unless the profile states them", () => {
    const r = (text: string) => ({ text, type: "required" as const, kind: "skill", status: "met" as const, cited: [{ id: 1, text: "x" }], note: "" });
    const out = languageGate([r("Fluent Korean and English"), r("Fluent Spanish"), r("Right to work in the UK"), r("Python")], "Built things. Conversational Spanish.");
    expect(out.map((x) => x.status)).toEqual(["not_met", "met", "not_met", "met"]);
  });
  it("country / language qualifiers keep titles apart; city qualifiers still merge", () => {
    expect(titleQualifier("Survey Technician, Tidal Platform (Korea)")).toBe("korea");
    expect(titleQualifier("Survey Technician (NYC)")).toBe("");
    const mk = (title: string) => ({ company: "Litware", title });
    expect(groupSim([mk("FDE (Korea)"), mk("FDE (Japan)"), mk("FDE")], new Set(["korea", "japan"])).length).toBe(3);
    expect(groupSim([mk("FDE (NYC)"), mk("FDE (SF)")], new Set(["nyc", "sf"])).length).toBe(1);
  });
});

import { effectiveTags } from "./index.js";
describe("title keyword tags", () => {
  it("forces forward_deployed_eng from the title, never removes tags", () => {
    expect(effectiveTags("Deployed Engineer (Early Career- SF)", ["customer_success", "applied_ai"]).sort()).toEqual(["applied_ai", "customer_success", "forward_deployed_eng"]);
    for (const t of ["Forward-Deployed Engineer", "Solutions Engineer, AI", "Deployment Strategist", "Customer Engineer"]) expect(effectiveTags(t, [])).toContain("forward_deployed_eng");
    expect(effectiveTags("Data Analyst", ["analytics"])).toEqual(["analytics"]);
  });
  it("forces bizops / product tags from BizOps-style titles, not from generic ops titles", () => {
    for (const t of ["Business Operations", "Strategy & Operations Associate", "Chief of Staff to the Harbourmaster", "Founder's Associate", "BizOps Manager"]) expect(effectiveTags(t, [])).toEqual(expect.arrayContaining(["bizops", "strategy_operations"]));
    expect(effectiveTags("Senior Product Manager - Payments", [])).toContain("product_management");
    expect(effectiveTags("3PL Operations Manager", ["operations"])).toEqual(["operations"]);
  });
});

describe("attitude requirements are soft", () => {
  const r = (text: string, status: "met" | "partial" | "not_met" | "unclear" = "not_met") => ({ text, short: text, type: "required" as const, kind: "other" as const, status, note: "", cited: [] });
  it("excited-about / ownership / bias-toward-action lines become soft and leave the required share", () => {
    const reqs = languageGate([r("Are excited about shipping AI agents in production", "unclear"), r("Take responsibility for outcomes, not just recommendations", "met"), r("Have a bias toward action and enjoy figuring things out as you go", "met"), r("Strong Python", "met"), r("3+ years of SQL", "not_met")] as never, "python");
    expect(reqs.map((x) => x.kind)).toEqual(["soft", "soft", "soft", "other", "other"]);
    expect(requiredShareFor(reqs)).toBe(0.5);
    expect(languageGate([r("Are excited about X", "unclear")] as never, "", { attitude: false })[0]!.kind).toBe("other");
    expect(languageGate([r("Experience with Kubernetes", "not_met"), r("Customer-facing POCs", "partial")] as never, "").map((x) => x.kind)).toEqual(["other", "other"]);
  });
});
import { requiredShare as requiredShareFor } from "./index.js";

import { Requirement } from "./facts.js";
describe("requirement kind tolerance", () => {
  it("maps an unknown kind to other instead of rejecting the posting", () => {
    expect(Requirement.parse({ text: "x", type: "required", kind: "attitude" }).kind).toBe("other");
    expect(Requirement.parse({ text: "x", type: "required", kind: "yoe" }).kind).toBe("yoe");
  });
});

import { finalTier, locationWeight, displayCompany, selectDigest, CriteriaConfig as CC } from "./index.js";
describe("generic ranking rules", () => {
  const t = { cutoffs: [1, 0.75, 0.5], deadline_days: 14, boost_days: 7, penalty_days: 30, demote_below: 0.8, min_checked_for_a: 3 };
  const rq = (status: "met" | "unclear", n: number) => Array.from({ length: n }, () => ({ type: "required" as const, status }));
  const one = { location: 1, seniority: 1, start: 1, company: 1 };
  it("Tier A needs >= 3 checked required items; fewer -> B", () => {
    expect(finalTier(t, 1, rq("met", 3), one)).toBe("A");
    expect(finalTier(t, 1, rq("met", 2), one)).toBe("B");
    expect(finalTier(t, 1, [...rq("met", 2), ...rq("unclear", 3)], one)).toBe("B");
  });
  it("combined preference multiplier < 0.8 drops one tier (A->B, B->C, C stays)", () => {
    const low = { ...one, location: 0.7 };
    expect(finalTier(t, 1, rq("met", 3), low)).toBe("B");
    expect(finalTier(t, 0.8, rq("met", 3), low)).toBe("C");
    expect(finalTier(t, 0.5, rq("met", 3), low)).toBe("C");
    expect(finalTier(t, 1, rq("met", 3), { ...one, location: 0.9, seniority: 0.9 })).toBe("A");      // 0.81 >= 0.8: kept
    expect(finalTier(t, 1, rq("met", 3), { ...one, location: 0.85, seniority: 0.9 })).toBe("B");     // 0.765 < 0.8: demoted
  });
  it("location weight country_not: all listed locations outside the country", () => {
    const rank = { default_location_weight: 1, location_weights: [{ match: { city: "New York" }, weight: 1 }, { match: { country_not: "US" }, weight: 0.7 }] } as never;
    const f = (locs: { city: string | null; state: string | null; country: string | null }[], workplace = "onsite") => ({ locations: locs, workplace }) as never;
    expect(locationWeight(rank, f([{ city: "London", state: null, country: "UK" }]))).toBe(0.7);
    expect(locationWeight(rank, f([{ city: "London", state: null, country: "UK" }, { city: "Austin", state: "TX", country: "US" }]))).toBe(1);
    expect(locationWeight(rank, f([{ city: "New York", state: "NY", country: "US" }]))).toBe(1);
    expect(locationWeight(rank, f([{ city: "Toronto", state: null, country: null }]))).toBe(0.7);       // a known non-US city counts even without a country
    expect(locationWeight(rank, f([{ city: "Springfield", state: null, country: null }]))).toBe(1);   // unknown place: no penalty
  });
  it("company display name drops source qualifiers", () => {
    expect(displayCompany("Contoso (US experienced)")).toBe("Contoso");
    expect(displayCompany("BCG (incl. BCG X)")).toBe("BCG");
    expect(displayCompany("Stripe")).toBe("Stripe");
  });
  it("max_per_company limits entries per company in a digest", () => {
    const crit = { category_mode: { type: "weight", weights: {} }, output: { daily_max: 10, min_score: 0, max_per_company: 2 } } as never;
    const m = (id: string, company: string, score: number) => ({ id, category: "c", company, score, fit: 50, preRanked: true, delivered: false, timesShown: 0, lastShownAt: null });
    const sel = selectDigest([m("a1", "A", 9), m("a2", "A", 8), m("a3", "A", 7), m("b1", "B", 1)], crit);
    expect(sel.items.map((i) => i.id)).toEqual(["a1", "a2", "b1"]);
  });
});
void CC;

import { linkLocation } from "./index.js";
describe("apply-link location", () => {
  const chi = [{ city: "Chicago", state: "IL" }];
  const f = (workplace = "onsite", locations: { city: string | null; state: string | null; country: string | null }[] = []) => ({ workplace, locations });
  const wd = "https://contoso.wd3.myworkdayjobs.com/US_Experienced_Careers/job/NY-New-York/Deals-IT-Senior-Associate_772097WD";
  it("multi-office Workday req: link is the user's office, shown location matches it", () => {
    expect(linkLocation({ url: wd, location: "NY-New York; TX-Dallas; IL-Chicago", facts: f() }, chi, true)).toEqual({ url: wd.replace("NY-New-York", "IL-Chicago"), shown: "Chicago, IL" });
  });
  it("other Workday slug shapes (City-ST-USA) are swapped too; an already-right slug is untouched", () => {
    const hl = "https://hl.wd1.myworkdayjobs.com/Lateral/job/Atlanta-GA-USA/Associate-FDD_R2094";
    expect(linkLocation({ url: hl, location: "Atlanta, GA; Chicago, IL; Dallas, TX", facts: f() }, chi, true)).toEqual({ url: hl.replace("Atlanta-GA-USA", "Chicago-IL"), shown: "Chicago, IL" });
    const ok = "https://stout.wd5.myworkdayjobs.com/Stout/job/Chicago-IL/Assoc_r2274-1";
    expect(linkLocation({ url: ok, location: "Chicago, IL", facts: f() }, chi, true)!.url).toBe(ok);
  });
  it("local-only user: a job with no posting in their place fails; remote and non-local-only users keep it", () => {
    expect(linkLocation({ url: wd, location: "NY-New York; TX-Dallas", facts: f() }, chi, true)).toBeNull();
    expect(linkLocation({ url: wd, location: "NY-New York; TX-Dallas", facts: f("remote") }, chi, true)).toEqual({ url: wd, shown: "Remote" });
    expect(linkLocation({ url: wd, location: "NY-New York; TX-Dallas", facts: f() }, chi, false)).toEqual({ url: wd, shown: "New York, NY" });
  });
  it("single-office posting keeps its own url; zip/country noise dropped", () => {
    expect(linkLocation({ url: "https://careers.ey.com/x", location: "Chicago, IL, US, 60606", facts: f() }, chi, true)).toEqual({ url: "https://careers.ey.com/x", shown: "Chicago, IL" });
  });
  it("representative prefers the employer's own posting over an aggregator copy", () => {
    const loc = [{ city: "Chicago", state: "IL", country: "US" }];
    const rep = pickRepresentative([{ score: 90, via_aggregator: true, facts: { locations: loc } }, { score: 70, via_aggregator: false, facts: { locations: loc } }], chi);
    expect(rep.score).toBe(70);
  });
});

import { isStale, finalTier as finalTier2 } from "./index.js";
describe("stale postings", () => {
  const now = new Date("2026-11-09T12:00:00Z");
  it("older than stale_after_days with no future deadline is stale; a future deadline or unknown age is not", () => {
    expect(isStale(91, null, now, 90)).toBe(true);
    expect(isStale(90, null, now, 90)).toBe(false);
    expect(isStale(200, "2026-11-20", now, 90)).toBe(false);
    expect(isStale(200, "2026-11-01", now, 90)).toBe(true);
    expect(isStale(null, null, now, 90)).toBe(false);
  });
  it("stale drops one tier", () => {
    const t = { cutoffs: [1, 0.75, 0.5], deadline_days: 14, boost_days: 7, penalty_days: 30, demote_below: 0.8, min_checked_for_a: 3 };
    const reqs = Array.from({ length: 3 }, () => ({ type: "required" as const, status: "met" as const }));
    const one = { location: 1, seniority: 1, start: 1, company: 1 };
    expect(finalTier2(t, 1, reqs, one, true)).toBe("B");
    expect(finalTier2(t, 0.8, reqs, one, true)).toBe("C");
  });
});

import { isNonUsRemote, presentRow } from "./index.js";
describe("remote scope outside the US", () => {
  const f = (over: object) => ({ workplace: "remote", remote_scope: "region", locations: [], ...over }) as never;
  it("listed locations all non-US, or a non-US region named in the location text / title, is non-US remote", () => {
    expect(isNonUsRemote(f({ locations: [{ city: "London", state: null, country: "UK" }] }))).toBe(true);
    expect(isNonUsRemote(f({}), "Remote - EMEA Solutions Architect, EPM - Nordics")).toBe(true);
    expect(isNonUsRemote(f({}), "Remote Nordics")).toBe(true);
  });
  it("US-scoped, anywhere, mixed US + non-US and unknown stay US", () => {
    expect(isNonUsRemote(f({ remote_scope: "anywhere" }), "Remote Europe")).toBe(false);
    expect(isNonUsRemote(f({ locations: [{ city: "London", state: null, country: "UK" }, { city: "Austin", state: "TX", country: "US" }] }))).toBe(false);
    expect(isNonUsRemote(f({}), "Remote - US or Canada")).toBe(false);
    expect(isNonUsRemote(f({}), "Remote")).toBe(false);
    expect(isNonUsRemote({ workplace: "onsite", locations: [], remote_scope: null } as never, "London UK")).toBe(false);
  });
  it("non-US remote takes the non-US weight and not the generic remote weight", () => {
    const rank = { default_location_weight: 0.9, location_weights: [{ match: { remote: true }, weight: 1 }, { match: { country_not: "US" }, weight: 0.7 }] } as never;
    expect(locationWeight(rank, f({}), "Remote Nordics")).toBe(0.7);
    expect(locationWeight(rank, f({}), "Remote")).toBe(1);
  });
});
describe("presentRow (one render source for email and tracker)", () => {
  const crit = { hard: { locations: [{ city: "Chicago", state: "IL" }], location_mode: "local_only" }, rank: { location_weights: [] } } as never;
  const wd = "https://contoso.wd3.myworkdayjobs.com/US_Experienced_Careers/job/NY-New-York/Deals-IT_772097WD";
  const row = { url: wd, location: "NY-New York; IL-Chicago", company: "Contoso (US experienced)", facts: { locations: [], workplace: "onsite" } };
  it("stored (live-checked) values win; an unverified rewritten link falls back to the feed URL and its own location; company name is clean", () => {
    expect(presentRow(row, crit, { link_url: wd.replace("NY-New-York", "IL-Chicago"), shown_location: "Chicago, IL" })).toEqual({ url: wd.replace("NY-New-York", "IL-Chicago"), shown: "Chicago, IL", company: "Contoso" });
    expect(presentRow(row, crit)).toEqual({ url: wd, shown: "New York, NY", company: "Contoso" });
    expect(presentRow({ ...row, location: "NY-New York; TX-Dallas" }, crit)).toBeNull();
  });
});

import { isNonUsPosting, titleImpliedYoe, applyHardFilters as ahf, pickDaily as pd } from "./index.js";
describe("title-implied seniority, thin evidence, non-US cap, mix quotas", () => {
  const hard = { locations: [], location_mode: "anywhere", workplace_allowed: ["onsite", "hybrid", "remote"], employment_types: ["full_time"], seniority_excluded: [], pay_currency: "USD", max_yoe_required: 3, yoe_gap_cut: 2 } as never;
  const facts = (o: object = {}) => ({ seniority: "associate", employment_type: "full_time", yoe_min: null, locations: [], workplace: "onsite", remote_scope: null, ...o }) as never;
  it("titles imply years when the posting states none", () => {
    expect(titleImpliedYoe("Senior Associate, Consulting")).toBe(4);
    expect(titleImpliedYoe("Sr. Solutions Engineer")).toBe(4);
    expect(titleImpliedYoe("Staff Engineer")).toBe(7);
    expect(titleImpliedYoe("Associate Product Manager")).toBeNull();
    expect(titleImpliedYoe("Lead Generation Analyst")).toBeNull();
    expect(titleImpliedYoe("Solutions Engineer")).toBeNull();
  });
  it("experience-gap cut uses the title when yoe is unstated, but never overrides a stated minimum", () => {
    const run = (title: string, f: object) => ahf(hard, { title, company: "X", facts: facts(f) }, { candidateYoe: 1.5 });
    expect(run("Senior Associate", {})).toMatchObject({ pass: false, reason: "yoe_gap" });
    expect(run("Senior Associate", { yoe_min: 1 }).pass).toBe(true);       // posting says 1+: trust it
    expect(run("Solutions Engineer", {}).pass).toBe(true);
  });
  it("thin evidence (< 2 checked required items) never ranks above C", () => {
    const t = { cutoffs: [1, 0.75, 0.5], deadline_days: 14, boost_days: 7, penalty_days: 30, demote_below: 0.8, min_checked_for_a: 3 };
    const one = { location: 1, seniority: 1, start: 1, company: 1 };
    const met = (n: number) => Array.from({ length: n }, () => ({ type: "required" as const, status: "met" as const }));
    expect(finalTier(t, 1, met(1), one)).toBe("C");
    expect(finalTier(t, 1, met(0), one)).toBe("C");
    expect(finalTier(t, 1, met(2), one)).toBe("B");
  });
  it("non-US: all places abroad, or UK/EMEA-scoped remote; US and US-tied remote are not", () => {
    const loc = (country: string | null, state: string | null = null) => ({ city: null, state, country });
    expect(isNonUsPosting(facts({ locations: [loc("United Kingdom")] }))).toBe(true);
    expect(isNonUsPosting(facts({ workplace: "remote", remote_scope: "country", locations: [] }), "Remote - EMEA Account Executive")).toBe(true);
    expect(isNonUsPosting(facts({ locations: [loc("United States", "NY")] }))).toBe(false);
    expect(isNonUsPosting(facts({ workplace: "remote", remote_scope: "anywhere", locations: [] }), "Remote")).toBe(false);
  });
  it("max_non_us_per_digest keeps the best non-US match and drops the rest, new and still-open alike", () => {
    const crit = { category_mode: { type: "weight", weights: {} }, output: { daily_max: 4, max_non_us_per_digest: 1, min_score: 0, max_per_company: 2 } } as never;
    const m = (id: string, score: number, nonUs: boolean, delivered = false) => ({ id, category: "A", company: id, score, nonUs, delivered, timesShown: delivered ? 1 : 0, lastShownAt: delivered ? new Date() : null });
    const sel = selectDigest([m("us1", 90, false), m("uk1", 95, true), m("uk2", 80, true), m("us2", 70, false), m("ukOld", 60, true, true)], crit);
    expect(sel.items.map((i) => i.id)).toEqual(["uk1", "us1", "us2"]);
  });
  it("mix quotas use largest remainder: 0.45/0.2/0.15/0.1/0.1 of 10 = 5/2/1/1/1 and the minorities are not squeezed out", () => {
    const shares = { A: 0.45, B: 0.2, C: 0.15, D: 0.1, E: 0.1 };
    const items = Object.keys(shares).flatMap((c) => Array.from({ length: 8 }, (_, i) => ({ id: `${c}${i}`, category: c, score: c === "A" ? 100 - i : 50 - i })));
    const picked = pd(items, { type: "mix", shares } as never, 10, 0);
    const by = (c: string) => picked.filter((x) => x.category === c).length;
    expect([by("A"), by("B"), by("C"), by("D"), by("E")]).toEqual([5, 2, 1, 1, 1]);
  });
});
describe("Member of Technical Staff is not a staff-level title", () => {
  it("no implied years", () => { expect(titleImpliedYoe("Member of Technical Staff - Frontend")).toBeNull(); expect(titleImpliedYoe("Staff Software Engineer")).toBe(7); });
});

describe("Manager is senior only as a level", () => {
  it("level managers imply ~4 years", () => {
    for (const x of ["Engineering Manager, Platform", "Manager of Customer Success", "Manager, M&A Tax Consulting", "Consulting - Manager", "Senior Manager, Operations", "Data Science Manager"]) expect(titleImpliedYoe(x), x).toBe(4);
  });
  it("role-name managers do not, unless prefixed Senior/Lead/Group/Principal", () => {
    for (const x of ["Product Manager", "Program Manager", "Project Manager", "Technical Program Manager", "Account Manager", "Customer Success Manager", "Partner Manager", "Product Manager, AI Platform"]) expect(titleImpliedYoe(x), x).toBeNull();
    for (const x of ["Senior Product Manager", "Lead Program Manager", "Group Product Manager", "Sr. Account Manager"]) expect(titleImpliedYoe(x), x).toBe(4);
    expect(titleImpliedYoe("Principal Product Manager")).toBe(7);
  });
});

import { categoryTitleOk, isNonUsPosting as nonUs2 } from "./index.js";
import { readFileSync as rf } from "node:fs";
// invented categories for the title rules
const DOCKS = { title_include: ["\\bplanner\\b"], title_exclude: ["^\\s*(welder|rigger)\\b", "\\bcadet\\b"] };
const SURVEY = { title_exclude_unless_company: { company: "\\bsurveyors\\b", title: ["\\bdiver\\b"] } };

describe("category title rules and non-US cities", () => {
  it("title rules: a required word, and words that rule a title out", () => {
    for (const t of ["Berth Planner", "Senior Voyage Planner"]) expect(categoryTitleOk(DOCKS, t), t).toBe(true);
    for (const t of ["Berth Supervisor", "Welder and Planner", "Planner Cadet"]) expect(categoryTitleOk(DOCKS, t), t).toBe(false);
  });
  it("a named non-US city counts as non-US when the extractor gave no country", () => {
    const f = (city: string) => ({ workplace: "onsite", remote_scope: null, locations: [{ city, state: null, country: null }] }) as never;
    expect(nonUs2(f("London"))).toBe(true);
    expect(nonUs2(f("Bengaluru"))).toBe(true);
    expect(nonUs2(f("New York"))).toBe(false);
    expect(nonUs2({ workplace: "onsite", remote_scope: null, locations: [{ city: "Palo Alto", state: null, country: null }, { city: "Bengaluru", state: null, country: null }] } as never)).toBe(false);   // one place unknown/US: not non-US
    expect(nonUs2(f("Newcastle"))).toBe(true);
  });
});

describe("location text 'City, US, Region' (Greenhouse style)", () => {
  it("'US' is a country, not a state: New York, US, New York matches a New York, NY preference", () => {
    const f = { locations: [{ city: "New York", state: "NY", country: "US" }], workplace: "unknown" } as never;
    const pref = [{ city: "Chicago", state: "IL" }, { city: "New York", state: "NY" }];
    expect(linkLocation({ url: "https://x/1", location: "New York, US, New York", facts: f }, pref, true)).toMatchObject({ shown: "New York" });
  });
});

describe("multi-office reqs, Climate Product / Consulting / Credit title rules", () => {
  const pref = [{ city: "Chicago", state: "IL" }];
  it("feed lists one office, extracted facts list the user's: the req is the Chicago link (and still null when facts lack Chicago)", () => {
    const withChi = { locations: [{ city: "New York", state: "NY", country: "US" }, { city: "Chicago", state: null, country: null }], workplace: "hybrid" } as never;
    expect(linkLocation({ url: "https://careers.ey.com/job/1", location: "New York, NY, US, 10001", facts: withChi }, pref, true)).toEqual({ url: "https://careers.ey.com/job/1", shown: "Chicago (posted under New York)" });
    const noChi = { locations: [{ city: "New York", state: "NY", country: "US" }, { city: "Boston", state: null, country: null }], workplace: "hybrid" } as never;
    expect(linkLocation({ url: "https://careers.ey.com/job/2", location: "New York, NY, US, 10001", facts: noChi }, pref, true)).toBeNull();
  });
  it("a title ruled out unless the employer is the right kind of firm", () => {
    expect(categoryTitleOk(SURVEY, "Survey Diver", "Tailspin Shipping")).toBe(false);
    expect(categoryTitleOk(SURVEY, "Survey Diver", "Northwind Surveyors")).toBe(true);
    expect(categoryTitleOk(SURVEY, "Survey Analyst", "Tailspin Shipping")).toBe(true);
  });
});

describe("display rules: company codes and office tools", () => {
  it("leading internal codes and legal suffixes are stripped from company names", () => {
    expect(displayCompany("LE0008 Cohen & Co Advisory, LLC")).toBe("Cohen & Co Advisory");
    expect(displayCompany("Contoso (US experienced)")).toBe("Contoso");
    expect(displayCompany("Golub Capital")).toBe("Golub Capital");
  });
  it("basic office tools are soft; advanced Excel / modeling / SQL stay requirements", async () => {
    const { isBasicOfficeTools } = await import("./verify.js");
    for (const t of ["Excel, Word, PowerPoint", "Proficiency in Microsoft Office", "Google Workspace", "Strong Excel and Outlook skills", "Proficient in Excel, Word, PowerPoint and other software"]) expect(isBasicOfficeTools(t)).toBe(true);
    for (const t of ["Advanced Excel", "Intermediate Excel and modeling", "Excel and SQL", "Financial modeling in Excel"]) expect(isBasicOfficeTools(t)).toBe(false);
  });
});
