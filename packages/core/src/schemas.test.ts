import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CriteriaConfig, enabledCategories, parseFacts, PostingFacts } from "./index.js";

const local = JSON.parse(readFileSync(new URL("../../../data/fixtures/engine_criteria.json", import.meta.url), "utf8"));

describe("CriteriaConfig", () => {
  it("accepts the local's criteria unchanged", () => {
    expect(CriteriaConfig.safeParse(local).success).toBe(true);
  });

  it("accepts the intern shape with no schema changes", () => {
    const intern = structuredClone(local);
    intern.hard.employment_types = ["internship"];
    intern.hard.seniority_excluded = [];
    intern.hard.pay_floor = null;
    intern.rank.pay_target = null;
    intern.rank.start_windows = [{ label: "summer 2027", from: "2027-06-01", to: "2027-08-31", weight: 1.0 }];
    expect(CriteriaConfig.safeParse(intern).success).toBe(true);
  });

  it("accepts the second shape: relocation-open, exclusions, location + company weights, weight mode", () => {
    const anywhere = structuredClone(local);
    anywhere.hard.locations = [];
    anywhere.hard.location_mode = "anywhere";
    anywhere.hard.locations_excluded = [{ city: "Phoenix", state: "AZ" }, { state: "NV" }, { city: "Portland" }];
    anywhere.rank.location_weights = [
      { match: { city: "Austin", state: "TX" }, weight: 1.0 },
      { match: { city: "Denver", state: "CO" }, weight: 1.05 },
      { match: { remote: true }, weight: 1.0 },
    ];
    anywhere.rank.company_boost = { Aquarium: 1.2 };
    anywhere.categories = [
      { name: "Field Deployment", description: "x" },
      { name: "Parks & Museums", description: "y" },
    ];
    anywhere.category_mode = { type: "weight", weights: { "Field Deployment": 1.0, "Parks & Museums": 0.8 } };
    expect(CriteriaConfig.safeParse(anywhere).success).toBe(true);
  });

  it("rejects unresolved CONFIRM placeholders (never seed guesses)", () => {
    const bad = structuredClone(local);
    bad.hard.pay_floor = "CONFIRM";
    expect(CriteriaConfig.safeParse(bad).success).toBe(false);
  });

  it("rejects mix shares that don't sum to 1 and unknown category keys", () => {
    const a = structuredClone(local);
    a.category_mode.shares["Supply Chain Planning"] = 0.9;
    expect(CriteriaConfig.safeParse(a).success).toBe(false);
    const b = structuredClone(local);
    b.category_mode.shares = { Nope: 1 };
    expect(CriteriaConfig.safeParse(b).success).toBe(false);
  });
});

describe("PostingFacts", () => {
  const ok = {
    seniority: "analyst", employment_type: "full_time", yoe_min: 2, yoe_max: 4,
    pay_min: null, pay_max: null, pay_period: null, pay_currency: null, deadline: null,
    locations: [{ city: "Chicago", state: "IL", country: "US" }],
    workplace: "hybrid", remote_scope: null, start_date: null,
    function_tags: ["demand_planning"],
    requirements: [{ text: "BS in Accounting", type: "required", kind: "degree" }],
  };
  it("accepts a valid extract", () => expect(PostingFacts.safeParse(ok).success).toBe(true));
  it("rejects unknown enum values and missing fields (no free-form facts)", () => {
    expect(PostingFacts.safeParse({ ...ok, seniority: "ceo" }).success).toBe(false);
    const { yoe_min: _omit, ...rest } = ok;
    expect(PostingFacts.safeParse(rest).success).toBe(false);
  });
});

describe("parseFacts", () => {
  const ok = { seniority: "analyst", employment_type: "full_time", yoe_min: null, yoe_max: null, pay_min: null, pay_max: null, pay_period: null, pay_currency: null, deadline: null,
    locations: [], workplace: "remote", remote_scope: null, start_date: null, function_tags: [], requirements: [] };
  it("coerces out-of-vocabulary enum words to unknown instead of failing", () => {
    const r = parseFacts({ ...ok, seniority: "staff", workplace: "flexible" });
    expect(r.ok && r.facts.seniority).toBe("unknown");
    expect(r.ok && r.facts.workplace).toBe("unknown");
  });
  it("nullable enums outside the vocabulary become null", () => {
    const r = parseFacts({ ...ok, pay_period: "month", remote_scope: "global" });
    expect(r.ok && [r.facts.pay_period, r.facts.remote_scope]).toEqual([null, null]);
  });
  it("still rejects structurally invalid facts", () => {
    expect(parseFacts({ ...ok, yoe_min: "three" }).ok).toBe(false);
    expect(parseFacts(null).ok).toBe(false);
  });
});

describe("example seeds", () => {
  it.each(["clinic_criteria.json", "studio_criteria.json"])("%s is a valid criteria file", (f) => {
    expect(CriteriaConfig.safeParse(JSON.parse(readFileSync(new URL(`../../../data/seeds/${f}`, import.meta.url), "utf8"))).success).toBe(true);
  });
});

describe("category.enabled", () => {
  const cfg = () => JSON.parse(readFileSync(new URL("../../../data/fixtures/engine_criteria.json", import.meta.url), "utf8"));
  it("defaults to true; disabled categories are kept but excluded by enabledCategories", () => {
    const c = CriteriaConfig.parse(cfg());
    expect(c.categories.some((x) => !x.enabled)).toBe(true);
    expect(enabledCategories(c).every((x) => x.enabled)).toBe(true);
    expect(enabledCategories(c).length).toBe(c.categories.length - 2);
    const d = cfg(); delete d.categories[0].enabled;
    expect(CriteriaConfig.parse(d).categories[0]!.enabled).toBe(true);
  });
  it("at least one category must be enabled", () => {
    const d = cfg(); for (const x of d.categories) x.enabled = false;
    expect(CriteriaConfig.safeParse(d).success).toBe(false);
  });
});
