import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildPrefilter, CriteriaConfig } from "./index.js";

const load = (f: string) => CriteriaConfig.parse(JSON.parse(readFileSync(new URL(`../../../data/fixtures/${f}`, import.meta.url), "utf8")));
const local = load("engine_criteria.json");                       // local_only
const anywhere = load("engine_remote_criteria.json");                       // anywhere + exclusions
const p = (title: string, location: string | null, company = "Acme") => ({ title, location, company });

describe("prefilter (derived from users' criteria)", () => {
  it("one local-only user: off-city listings are skipped, ambiguous/unknown ones pass", () => {
    const f = buildPrefilter([local]);
    expect(f(p("Analyst", "Denver, CO"))).toMatchObject({ keep: false, reason: "location" });
    expect(f(p("Analyst", "USA TX Dallas 100 Main St; USA CA Irvine"))).toEqual({ keep: true });
    expect(f(p("Analyst", "Dallas, TX"))).toEqual({ keep: true });
    expect(f(p("Analyst", "Remote - US"))).toEqual({ keep: true });
    expect(f(p("Analyst", "2 Locations"))).toEqual({ keep: true });
    expect(f(p("Analyst", null))).toEqual({ keep: true });
    expect(f(p("Analyst", "Texas, United States"))).toEqual({ keep: true });      // state only: city unknown
  });
  it("an 'anywhere' user keeps everything the local user would drop (only their own exclusions bite)", () => {
    const f = buildPrefilter([anywhere]);
    expect(f(p("Engineer", "Denver, CO"))).toEqual({ keep: true });
    expect(f(p("Engineer", "Phoenix, AZ"))).toMatchObject({ keep: false, reason: "location_excluded" });
    expect(f(p("Engineer", "Reno, NV"))).toMatchObject({ keep: false, reason: "location_excluded" });
    expect(f(p("Engineer", "Phoenix, AZ; New York, NY"))).toEqual({ keep: true });
  });
  it("union over users: skipped only if EVERY user rejects", () => {
    const f = buildPrefilter([local, anywhere]);
    expect(f(p("Engineer", "Denver, CO"))).toEqual({ keep: true });                  // anywhere user could want it
    expect(f(p("Engineer", "Phoenix, AZ"))).toMatchObject({ keep: false, reason: "location+location_excluded" });
  });
  it("intern titles are skipped only when every user excludes interns", () => {
    expect(buildPrefilter([local, anywhere])(p("Summer Analyst Intern", "Dallas, TX"))).toMatchObject({ keep: false, reason: "intern_excluded" });
    const wantsInterns = CriteriaConfig.parse({ ...JSON.parse(JSON.stringify(local)), hard: { ...local.hard, seniority_excluded: [], employment_types: ["internship"] } });
    expect(buildPrefilter([local, wantsInterns])(p("Summer Analyst Intern", "Dallas, TX"))).toEqual({ keep: true });
  });
  it("title_exclude / company_block come from criteria", () => {
    const c = CriteriaConfig.parse({ ...JSON.parse(JSON.stringify(anywhere)), hard: { ...anywhere.hard, title_exclude: ["recruiter"], company_block: ["evilcorp"] } });
    expect(buildPrefilter([c])(p("Senior Recruiter", "NYC"))).toMatchObject({ keep: false, reason: "title_excluded" });
    expect(buildPrefilter([c])(p("Engineer", "NYC", "EvilCorp Inc"))).toMatchObject({ keep: false, reason: "company_blocked" });
  });
  it("operator noise words are ignored when any user's category text mentions them", () => {
    const f = buildPrefilter([anywhere], ["teller", "cashier"]);
    expect(f(p("Bank Teller", "Dallas, TX"))).toMatchObject({ keep: false, reason: "title_noise" });
    const wantsTellers = CriteriaConfig.parse({ ...JSON.parse(JSON.stringify(anywhere)), categories: [{ name: "Retail Banking", description: "bank teller and branch roles", function_tags: ["x"] }], category_mode: { type: "weight", weights: { "Retail Banking": 1 } } });
    expect(buildPrefilter([wantsTellers], ["teller"])(p("Bank Teller", "Dallas, TX"))).toEqual({ keep: true });
  });
  it("no users -> nothing is skipped", () => expect(buildPrefilter([])(p("Anything", "Anywhere"))).toEqual({ keep: true }));
});
