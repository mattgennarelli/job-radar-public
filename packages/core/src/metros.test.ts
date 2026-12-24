import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { applyHardFilters, CriteriaConfig, expandMetros, Metros, metroCities, renderDigest } from "./index.js";
import local from "../../../data/fixtures/engine_criteria.json" with { type: "json" };
import anywhere from "../../../data/fixtures/engine_remote_criteria.json" with { type: "json" };

const metros = Metros.parse(parse(readFileSync(new URL("../../../data/metros.yaml", import.meta.url), "utf8"))).metros;
const loc = (city: string, state: string) => ({ city, state, country: "US" });
const facts: any = { seniority: "analyst", employment_type: "full_time", yoe_min: null, yoe_max: null, locations: [], workplace: "onsite", remote_scope: null, pay_min: null, pay_max: null, pay_period: null, requirements: [], function_tags: [], deadline: null, start_date: null };

describe("metro areas", () => {
  it("New York means the city and its metro, not the whole state", () => {
    const cities = metroCities("New York", undefined, metros).map((c) => c.city);
    expect(cities).toContain("Brooklyn");
    for (const upstate of ["Riverton", "Buffalo", "Albany"]) expect(cities).not.toContain(upstate);
  });

  it("Dallas covers its suburbs; the posting filter keeps a Plano job for a Dallas user", () => {
    const base = CriteriaConfig.parse(local), wide = expandMetros(base, metros);
    const p = { title: "Planning Associate", company: "Acme", facts: { ...facts, locations: [loc("Plano", "TX")] } };
    expect(applyHardFilters(base.hard, p, {})).toMatchObject({ pass: false, reason: "location" });
    expect(applyHardFilters(wide.hard, p, {}).pass).toBe(true);
    for (const c of ["Irving", "Frisco", "Addison", "Richardson", "Fort Worth", "Carrollton", "McKinney"]) expect(wide.hard.locations.some((g) => g.city === c && g.state === "TX"), c).toBe(true);
  });
  it("New York covers Jersey City / Hoboken / Brooklyn (other state allowed); Los Angeles covers Santa Monica ... Irvine", () => {
    expect(metroCities("New York", "NY", metros).map((c) => `${c.city},${c.state}`)).toEqual(expect.arrayContaining(["Jersey City,NJ", "Hoboken,NJ", "Brooklyn,NY"]));
    expect(metroCities("New York City", undefined, metros).length).toBeGreaterThan(5);
    expect(metroCities("Los Angeles", "CA", metros).map((c) => c.city)).toEqual(expect.arrayContaining(["Santa Monica", "Culver City", "Burbank", "Pasadena", "Irvine"]));
  });
  it("only the right Chicago: another state, or a non-anchor city, is not widened", () => {
    expect(metroCities("Chicago", "TX", metros)).toEqual([]);
    expect(metroCities("Springfield", "IL", metros)).toEqual([]);
    expect(metroCities(undefined, "IL", metros)).toEqual([]);
  });
  it("location weights widen with the same weight; excluded locations and remote rules are left alone; idempotent", () => {
    const base = CriteriaConfig.parse(anywhere), wide = expandMetros(base, metros);
    const w = (city: string) => wide.rank.location_weights!.find((x) => x.match.city === city)?.weight;
    expect(w("Round Rock")).toBe(w("Austin"));
    expect(w("Arlington")).toBe(w("Washington DC"));
    expect(wide.hard.locations_excluded).toEqual(base.hard.locations_excluded);
    expect(wide.rank.location_weights!.filter((x) => x.match.remote)).toEqual(base.rank.location_weights!.filter((x) => x.match.remote));
    expect(expandMetros(wide, metros).rank.location_weights).toHaveLength(wide.rank.location_weights!.length);
    expect(expandMetros(CriteriaConfig.parse(local), []).hard.locations).toEqual(CriteriaConfig.parse(local).hard.locations);
  });
});

describe("digest defaults and the no-new email", () => {
  it("daily_max defaults to 10 and still_open_max to 3 when a user's criteria say nothing", () => {
    const { daily_max: _d, ...output } = (local as any).output;
    const c = CriteriaConfig.parse({ ...local, output });
    expect(c.output.daily_max).toBe(10);
    expect(c.output.still_open_max).toBe(3);
  });
  const item = (id: string, label: "new" | "still_open") => ({ postingId: id, url: `https://x.test/${id}`, company: "Acme", title: `Role ${id}`, office: "Chicago", pay: "pay not listed", summary: "does things", required: { total: 2, met: 1, missing: [] }, limited: null, label });
  const d = (items: any[]) => ({ userEmail: "u@x", dateLabel: "Nov 24", items, summary: null, firstDigest: false });
  it("no new: subject and body say so, then the still-open list", () => {
    const r = renderDigest(d([item("a", "still_open")]));
    expect(r.subject).toBe("Job Radar — Nov 24 — No new matches today, 1 still open");
    expect(r.text).toContain("No new matches today. These earlier matches are still open:");
    expect(r.html).toContain("No new matches today.");
    expect(r.html).not.toContain("New for you");
    const none = renderDigest(d([]));
    expect(none.subject).toBe("Job Radar — Nov 24 — No new matches today");
  });
  it("new + still open: 'New for you' above the new ones, 'Still open' above the repeats", () => {
    const r = renderDigest(d([item("n", "new"), item("o", "still_open")]));
    expect(r.html.indexOf("New for you")).toBeLessThan(r.html.indexOf("Role n"));
    expect(r.html.indexOf("Role n")).toBeLessThan(r.html.indexOf("Still open"));
    expect(r.subject).toBe("Job Radar — Nov 24 — 1 new, 1 still open");
  });
});
