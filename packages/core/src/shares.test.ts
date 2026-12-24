import { describe, expect, it } from "vitest";
import { inCompanyGroup, placeQuotas, selectDigest, type EligibleMatch } from "./digest.js";
import { linkLocation } from "./digestItem.js";
import { readFileSync } from "node:fs";
import { AGENCY_TEXT, aiGigText, applyHardFilters, managerOrAbove, STAFFING_AGENCY } from "./filters.js";
import { categoryTitleOk } from "./criteria.js";
import { countedOffice } from "./digest.js";

const big4 = { name: "Big 4", companies: ["Contoso", "EY", "Deloitte", "KPMG"], max: 2 };
const crit = {
  category_mode: { type: "mix" as const, shares: { A: 1 } },
  output: { daily_max: 10, still_open_max: 3, max_per_company: 2, company_group_caps: [big4], location_shares: [{ name: "Chicago", share: 0.7, locations: [{ city: "Chicago" }] }, { name: "New York", share: 0.3, locations: [{ city: "New York" }] }], max_non_us_per_digest: null } as never,
};
const m = (id: string, company: string, place: string, score: number, delivered = false): EligibleMatch => ({ id, company, place, category: "A", score, delivered, timesShown: delivered ? 1 : 0, lastShownAt: delivered ? new Date("2026-12-01") : null });
const many = (place: string, n: number, base: number) => Array.from({ length: n }, (_, i) => m(`${place}${i}`, `${place} Co ${i}`, place, base - i));
const places = (ids: string[], all: EligibleMatch[]) => ids.map((id) => all.find((x) => x.id === id)!.place);

describe("company group caps and location shares", () => {
  it("matches whole words only", () => {
    expect(inCompanyGroup("EY-Parthenon", big4.companies)).toBe(true);
    expect(inCompanyGroup("Disney", big4.companies)).toBe(false);
  });
  it("splits daily_max 7/3 even when one side scores higher, and the other side fills a shortfall", () => {
    expect([...placeQuotas([{ name: "c", share: 0.7 }, { name: "n", share: 0.3 }], 10)]).toEqual([["c", 7], ["n", 3]]);
    const all = [...many("Chicago", 12, 100), ...many("New York", 12, 500)];
    const p = places(selectDigest(all, crit, { noFloor: true }).items.map((i) => i.id), all);
    expect(p.filter((x) => x === "Chicago")).toHaveLength(7);
    const short = [...many("Chicago", 12, 100), ...many("New York", 1, 500)];
    expect(selectDigest(short, crit, { noFloor: true }).newCount).toBe(10);
  });
  it("never lets a capped place exceed its share, new and still open; the email is shorter and Chicago still-open takes the room", () => {
    const capped = { ...crit, output: { ...(crit.output as object), location_shares: [{ name: "Chicago", share: 0.7, locations: [{ city: "Chicago" }] }, { name: "New York", share: 0.3, cap: true, locations: [{ city: "New York" }] }] } as never };
    const all = [...many("New York", 12, 500), ...Array.from({ length: 5 }, (_, i) => m(`old${i}`, `Old ${i}`, "Chicago", 50, true)), m("oldNY", "Old NY", "New York", 900, true)];
    const sel = selectDigest(all, capped, { noFloor: true });
    expect([sel.newCount, sel.stillOpenCount]).toEqual([3, 3]);
    expect(places(sel.items.filter((i) => i.label === "still_open").map((i) => i.id), all)).toEqual(["Chicago", "Chicago", "Chicago"]);
  });
  it("New York overflow uses no cap slot: the Chicago Contoso role still goes out", () => {
    const capped = { ...crit, output: { ...(crit.output as object), location_shares: [{ name: "Chicago", share: 0.7, locations: [{ city: "Chicago" }] }, { name: "New York", share: 0.3, cap: true, locations: [{ city: "New York" }] }] } as never };
    const all = [m("g", "Golub", "New York", 90), m("k", "Green", "New York", 89), m("j", "JPM", "New York", 88), m("ny1", "Contoso (US experienced)", "New York", 54), m("ny2", "Contoso", "New York", 50), m("chi", "Contoso", "Chicago", 35), m("ey", "EY", "Chicago", 20, true)];
    expect(selectDigest(all, capped, { noFloor: true }).items.map((i) => i.id)).toEqual(["g", "k", "j", "chi", "ey"]);
  });
  it("allows at most 2 of the group per email, new and still open together", () => {
    const all = [m("a", "Contoso", "Chicago", 90), m("b", "EY", "New York", 80), m("c", "Deloitte", "Chicago", 70), m("d", "KPMG", "Chicago", 60, true), m("e", "Kroll", "Chicago", 50, true)];
    expect(selectDigest(all, crit, { noFloor: true }).items.map((i) => i.id)).toEqual(["a", "b", "e"]);
  });
});

describe("linkLocation: aggregator wording", () => {
  const r = { url: "https://adzuna.example/1", location: "West Loop, Chicago", facts: { workplace: "onsite", locations: [{ city: "Chicago", state: "IL", country: "US" }] } };
  it("keeps a posting whose text names a preferred city the facts confirm", () => {
    expect(linkLocation(r, [{ city: "Chicago", state: "IL" }], true)).toEqual({ url: r.url, shown: "Chicago, IL" });
    expect(linkLocation(r, [{ city: "Boston", state: "MA" }], true)).toBeNull();
  });
});

describe("staffing agencies", () => {
  it("knows the firms and recruiter wording, not a consultancy's own clients", () => {
    for (const c of ["Green Key Resources", "Robert Half", "Hays", "Korn Ferry", "Selby Jennings"]) expect(STAFFING_AGENCY.test(c)).toBe(true);
    for (const c of ["Hays Companies", "Contoso", "Golub Capital"]) expect(STAFFING_AGENCY.test(c)).toBe(false);
    for (const x of ["Our client, a leading private credit fund, needs an analyst.", "My client is seeking an associate.", "We are hiring on behalf of our client in Chicago."]) expect(AGENCY_TEXT.test(x)).toBe(true);
    for (const x of ["You will support our client service team.", "Reports that present to our client the results.", "Address the issue on behalf of our client.", "Make sure our client is successful."]) expect(AGENCY_TEXT.test(x)).toBe(false);
  });
});

describe("AI-training gigs, banks, remote and the shown city", () => {
  const facts = { locations: [{ city: "New York City", state: "NY", country: null }], workplace: "remote", remote_scope: null, employment_type: "full_time", seniority: "unknown", function_tags: [] } as never;
  const hard = { locations: [{ city: "New York City", state: "NY" }], location_mode: "local_only", workplace_allowed: ["remote"], employment_types: ["full_time"], seniority_excluded: [] } as never;
  it("needs both AI-training work and gig wording", () => {
    expect(aiGigText("We are sharing a specialised opportunity to advance AI-powered financial reasoning.")).toBe(true);
    expect(aiGigText("Freelance experts evaluate AI responses.")).toBe(true);
    expect(aiGigText("Build annotation workflows and evaluate LLM outputs on our team.")).toBe(false);
  });
  it("cuts a remote role that is not tied to the city, even when the feed stamps one on it", () => {
    expect(applyHardFilters(hard, { title: "Deck Scheduler", company: "X", facts })).toMatchObject({ pass: false, reason: "location" });
    expect(applyHardFilters(hard, { title: "Deck Scheduler", company: "X", facts: { ...(facts as object), remote_scope: "tied_to_location" } as never }).pass).toBe(true);
    expect(applyHardFilters(hard, { title: "Rope Splicer", company: "Alignerr", facts })).toMatchObject({ reason: "ai_training_gig" });
  });
  it("keeps companies out of a category by name", () => {
    const cat = { company_exclude: ["\\b(temp pool|middlemen)\\b"] };
    for (const c of ["Acme Temp Pool", "Brightpath Middlemen"]) expect(categoryTitleOk(cat, "Berth Planner", c), c).toBe(false);
    for (const c of ["Contoso Marine", "Northwind Ferries"]) expect(categoryTitleOk(cat, "Berth Planner", c), c).toBe(true);
  });
  it("shows the city the posting was counted under", () => {
    const shares = [{ name: "Chicago", locations: [{ city: "Chicago", state: "IL" }] }, { name: "New York", locations: [{ city: "New York", state: "NY" }, { city: "Manhattan", state: "NY" }] }];
    const both = [{ city: "New York", state: "NY" }, { city: "Chicago", state: "IL" }] as never;
    expect(countedOffice("New York, NY", both, shares, "Chicago")).toBe("Chicago, IL (also New York)");
    expect(countedOffice("Manhattan, NY", [{ city: "Manhattan", state: "NY" }] as never, shares, "New York")).toBe("Manhattan, NY");
  });
});

describe("cut_manager_and_above", () => {
  it("cuts manager-and-above titles or levels, keeps roles open to a lower grade and senior individual contributors", () => {
    expect(managerOrAbove("manager", "Manager, Corporate Development")).toBe(true);
    expect(managerOrAbove("unknown", "Corporate Development Manager")).toBe(true);
    expect(managerOrAbove("director", "Deal Management Lead")).toBe(true);
    expect(managerOrAbove("unknown", "Associate Director, Valuation")).toBe(true);
    expect(managerOrAbove("unknown", "Associate/Vice President, Valuation Advisory")).toBe(false);
    expect(managerOrAbove("senior_ic", "Senior Associate (or Associate), Harbour Markets")).toBe(false);
    expect(managerOrAbove("unknown", "Operations Consulting Partnerships")).toBe(false);
    expect(managerOrAbove("senior_ic", "Manager Research Analyst")).toBe(false);
  });
});
