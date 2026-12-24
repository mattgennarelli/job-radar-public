import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { adjustSeniority, applyHardFilters, categoryTitleOk, effectiveSeniority, levelFitFromFacts, roleTextOf, languageNeededByTitle, requiredYoe, statedYoe, titleImpliedYoe, yearsFromRequirements } from "./index.js";

const hard = { locations: [], location_mode: "anywhere", workplace_allowed: ["onsite", "hybrid", "remote"], employment_types: ["full_time"], seniority_excluded: ["intern"], pay_floor: null, max_yoe_required: 3, yoe_gap_cut: 2 } as never;
const facts = (o: object = {}): any => ({ seniority: "unknown", employment_type: "full_time", yoe_min: null, yoe_max: null, locations: [], workplace: "onsite", remote_scope: null, pay_min: null, pay_max: null, pay_period: null, pay_currency: null, deadline: null, requirements: [], ...o });
const R = (text: string, kind = "skill") => ({ text, type: "required", kind });

describe("quality fixes", () => {
  it("years stated in requirement text: per requirement the smallest figure, across required ones the largest, soft ignored", () => {
    expect(yearsFromRequirements([R("At least 2 years of continuous work experience post-graduation for Senior Associate role"), R("At least 5 years of continuous work experience post-graduation for Consultant role")])).toBe(5);
    expect(yearsFromRequirements([R("Associates typically have 0-4 years of full-time work experience")])).toBe(0);
    expect(yearsFromRequirements([R("4+ years of experience"), { text: "10 years of leadership", type: "preferred", kind: "soft" }])).toBe(4);
    expect(yearsFromRequirements([R("Strong communication")])).toBeNull();
  });
  it("Litware 'Senior Associate/Surveyor, Experienced Hire': extracted yoe_min 2 loses to the 5 years the text states -> cut for a 3-year ceiling", () => {
    const f = facts({ seniority: "senior_associate", yoe_min: 2, requirements: [R("At least 2 years ... Senior Associate role"), R("At least 5 years ... Consultant role")] });
    expect(statedYoe(f)).toBe(5);
    expect(applyHardFilters(hard, { title: "Senior Associate/Surveyor, Experienced Hire, London", company: "Litware", facts: f }, { candidateYoe: 1.5 })).toEqual({ pass: false, reason: "yoe_too_high" });
    // the SQL-derived figure on slim facts (requirements empty) works the same
    expect(statedYoe(facts({ yoe_min: 2, yoe_text: 5 }))).toBe(5);
  });
  it("no stated years: pay >= $250K or an Architect / Research title reads as senior (4); junior research titles do not", () => {
    const none = { yoe_min: null, seniority: "unknown" as const };
    expect(requiredYoe({ ...none, ...facts({ pay_min: 240000, pay_max: 300000, pay_period: "year", pay_currency: "USD" }) } as never, "Operations Lead Associate")?.yoe).toBe(4);
    expect(requiredYoe({ ...none, ...facts() } as never, "Solutions Architect")?.yoe).toBe(4);
    expect(requiredYoe({ ...none, ...facts() } as never, "Research Scientist, Agents")?.yoe).toBe(4);
    expect(requiredYoe({ ...none, ...facts() } as never, "Research Analyst")).toBeNull();
    expect(requiredYoe({ ...none, ...facts({ pay_min: 90000, pay_max: 120000, pay_period: "year", pay_currency: "USD" }) } as never, "Operations Associate")).toBeNull();
    expect(applyHardFilters(hard, { title: "Solutions Architect", company: "X", facts: facts() }, { candidateYoe: 1.5 })).toEqual({ pass: false, reason: "yoe_gap" });
  });
  it("past deadline is excluded outright; a future one passes", () => {
    const now = new Date("2026-11-23T12:00:00Z");
    expect(applyHardFilters(hard, { title: "Analyst", company: "X", facts: facts({ deadline: "2026-11-20" }) }, { now })).toEqual({ pass: false, reason: "deadline_passed" });
    expect(applyHardFilters(hard, { title: "Analyst", company: "X", facts: facts({ deadline: "2026-11-23" }) }, { now }).pass).toBe(true);
    expect(applyHardFilters(hard, { title: "Analyst", company: "X", facts: facts({ deadline: "2026-12-03" }) }, { now }).pass).toBe(true);
  });
  it("a language the title demands that the resume never mentions cuts the posting", () => {
    expect(languageNeededByTitle("Account Executive (German speaking)", "English only")).toBe("german");
    expect(languageNeededByTitle("Customer Success Manager - Spanish Speaking", "I speak English")).toBe("spanish");
    expect(languageNeededByTitle("Associate, bilingual French", "fluent French and English")).toBeNull();
    expect(languageNeededByTitle("Solutions Engineer", "x")).toBeNull();
    expect(languageNeededByTitle("Personal Banker I - CHICAGO, IL (Spanish Speaking Preferred)", "x")).toBeNull();      // preferred, not required
    expect(applyHardFilters({ ...(hard as object), location_mode: "local_only", locations: [{ city: "Chicago", state: "IL" }] } as never, { title: "SDR (German Speaking)", company: "X", facts: facts({ locations: [{ city: "Munich", state: null, country: "DE" }] }) }, { resumeText: "x" })).toEqual({ pass: false, reason: "location" });   // credited to the place, not the language
    expect(languageNeededByTitle("Japan Market Lead", "x")).toBeNull();
    expect(applyHardFilters(hard, { title: "Account Executive (German speaking)", company: "X", facts: facts() }, { resumeText: "Example Institute, Python" })).toEqual({ pass: false, reason: "language_in_title" });
    expect(applyHardFilters(hard, { title: "Account Executive (German speaking)", company: "X", facts: facts() }, {}).pass).toBe(true);   // no resume given: not checked
  });
});

describe("Senior Associate and the implied-experience cut", () => {
  const f = (o: object = {}) => facts({ seniority: "senior_associate", ...o });
  const anywhere = { ...(hard as any), yoe_gap_cut: 2 } as never;
  const local = { ...(hard as any), yoe_gap_cut: 2, levels_requested: ["entry", "analyst", "associate", "senior_associate"] } as never;
  it("title-implied years are unchanged globally", () => {
    expect(titleImpliedYoe("Business Valuation, Senior Associate")).toBe(4);
    expect(titleImpliedYoe("Senior - Transaction Advisory Services")).toBe(4);
  });
  it("a user whose levels include senior_associate is not cut by title-implied years; others still are", () => {
    for (const title of ["Business Valuation, Senior Associate", "Senior - Transaction Advisory Services"]) {
      const p = { title, company: "X", facts: f() };
      expect(applyHardFilters(local, p, { candidateYoe: 1.9 }).pass).toBe(true);
      expect(applyHardFilters(anywhere, p, { candidateYoe: 1.9 })).toMatchObject({ pass: false, reason: "yoe_gap" });
    }
  });
  it("stated years still cut him, and Senior Manager is not a staff grade", () => {
    expect(applyHardFilters(local, { title: "Senior Associate, Valuation", company: "X", facts: f({ yoe_min: 5 }) }, { candidateYoe: 1.9 }).pass).toBe(false);
    expect(applyHardFilters(local, { title: "Senior Manager, Valuation", company: "X", facts: f({ seniority: "manager" }) }, { candidateYoe: 1.9 }).pass).toBe(false);
  });
});

describe("Nov 30 fixes: temp/agency cut, Senior title variants, Product Engineer duties", () => {
  it("temporary, seasonal, fixed-term and agency-staffed roles are cut for everyone; staffing-agency employers too", () => {
    for (const t of ["Receptionist | Temporary", "Receptionist (Temp to Perm)", "2027 Lock Operator (Seasonal)", "Senior Analyst - Harbor Desk (Temporary - 12-Month Fixed-Term Contract)", "Associate, Crew Relations (External Agency Staff)", "Office Services Assistant, Temporary"])
      expect(applyHardFilters(hard, { title: t, company: "X", facts: facts() }), t).toEqual({ pass: false, reason: "temp_or_agency" });
    expect(applyHardFilters(hard, { title: "Data Analyst", company: "Robert Half", facts: facts() })).toEqual({ pass: false, reason: "temp_or_agency" });
    for (const t of ["Template Engineer", "Contracts Manager", "Forward Deployed Engineer", "Agency Partnerships Lead"]) expect(applyHardFilters(hard, { title: t, company: "X", facts: facts() }).pass, t).toBe(true);
  });
  it("(Senior) / [Senior] / Senior/ read as senior like 'Senior X' when the extracted level is unknown", () => {
    for (const t of ["(Senior) Dockside Tool Builder, London - Litware Labs", "[Senior] Analyst", "Senior/ Lead Field Deployment Engineer", "Senior/Staff Product Designer", "Global Marketing (senior) Coordinator", "Senior Software Engineer"])
      expect(effectiveSeniority("unknown", t), t).toBe("senior_ic");
    for (const t of ["Junior/Senior/Staff Software Engineer", "Seniors Program Coordinator", "Forward Deployed Engineer"]) expect(effectiveSeniority("unknown", t), t).toBe("unknown");
    expect(effectiveSeniority("senior_associate", "(Senior) Consultant")).toBe("senior_associate");      // an extracted level wins
    expect(adjustSeniority("(Senior) Dock Systems Surveyor", "unknown")).toBe("senior_ic");
    // Litware's "(Senior)" posting states 1 year: the title still makes it a senior-level role for a 1.5-year candidate (was "match")
    expect(levelFitFromFacts({}, facts({ yoe_min: 1 }), "(Senior) Dockside Tool Builder, London - Litware Labs", 1.5)).toBe("over");
    expect(levelFitFromFacts({}, facts({ yoe_min: 1 }), "Dockside Tool Builder, London - Litware Labs", 1.5)).toBe("match");
    expect(applyHardFilters({ ...(hard as object), seniority_excluded: ["senior_ic"] } as never, { title: "[Senior] Analyst", company: "X", facts: facts() })).toEqual({ pass: false, reason: "seniority" });
  });
  it("a title that needs duties stays in its category only when the role shows one", () => {
    const cat = { title_needs_duties: { title: ["\\bfleet lead\\b"], duties: ["\\bdry[- ]?dock", "\\bvoyage plans?\\b"] } };
    const ok = (title: string, role_summary: string, reqs: string[]) => categoryTitleOk(cat, title, "X", roleTextOf({ role_summary, requirements: reqs.map((text) => ({ text })) }));
    expect(ok("Fleet Lead", "Keeps the depot tidy", ["Good timekeeping"])).toBe(false);
    expect(ok("Fleet Lead", "Books each dry-dock visit", [])).toBe(true);
    expect(ok("Fleet Lead", "Runs the yard", ["Writes a voyage plan"])).toBe(true);
    expect(ok("Deck Hand", "Keeps the depot tidy", [])).toBe(true);                                    // the rule is for that title only
    expect(categoryTitleOk(cat, "Fleet Lead", "X")).toBe(true);                                        // no role text: title rules only
  });
});
