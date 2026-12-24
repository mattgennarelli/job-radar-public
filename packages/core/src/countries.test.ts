import { describe, expect, it } from "vitest";
import { countryCode } from "./countries.js";
import { CriteriaConfig } from "./criteria.js";
import { applyHardFilters, type Geo } from "./filters.js";

const place = (country: string | null, city: string | null = null, state: string | null = null) => ({ city, state, country });
const job = (locations: ReturnType<typeof place>[], workplace = "remote", remote_scope: string | null = "country") => ({ title: "Software Engineer", company: "Acme",
  facts: { seniority: "associate", employment_type: "full_time", yoe_min: null, locations, workplace, remote_scope, requirements: [], function_tags: [], deadline: null, pay_min: null, pay_max: null } as never });
const hard = (location_mode: "anywhere" | "local_or_remote_anywhere", locations: Geo[] = [], extra: object = {}) => ({ location_mode, locations, workplace_allowed: ["onsite", "hybrid", "remote"],
  employment_types: ["full_time"], seniority_excluded: [], pay_floor: null, pay_currency: "USD", max_yoe_required: null, yoe_gap_cut: null, ...extra }) as never;
const passes = (h: never, p: ReturnType<typeof job>) => applyHardFilters(h, p).pass;
const NY = [{ city: "New York" }, { city: "Los Angeles" }];

describe("country names", () => {
  it.each([["US", "US"], ["United States", "US"], ["USA", "US"], ["United Kingdom", "GB"], ["UK", "GB"], ["CA", "CA"], ["IE", "IE"], ["Poland", "PL"], ["Europe", "REGION"], ["Springfield", null], [null, null]])("%s is %s", (text, code) => expect(countryCode(text)).toBe(code));
});

describe("remote jobs open to one country", () => {
  const h = hard("local_or_remote_anywhere", NY);
  it.each(["Poland", "United Kingdom", "IE", "CA", "Europe"])("%s only is left out", (c) => expect(passes(h, job([place(c)]))).toBe(false));
  it("stays when it includes the US, or names no country", () => {
    expect(passes(h, job([place("CA"), place("US")]))).toBe(true);
    expect(passes(h, job([place(null, null, "CA")]))).toBe(true);
    expect(passes(h, job([]))).toBe(true);
    expect(passes(h, job([place(null, "Remote")]))).toBe(true);
  });
  it("stays when the country is one of the user's places", () => {
    expect(passes(hard("local_or_remote_anywhere", [...NY, { city: "Canada" }]), job([place("CA")]))).toBe(true);
    expect(passes(hard("local_or_remote_anywhere", [{ city: "London", country: "UK" }]), job([place("United Kingdom")]))).toBe(true);
  });
  it("stays when it is open to any country", () => expect(passes(h, job([place("Poland")], "remote", "anywhere"))).toBe(true));
});

describe("anywhere means the user's own countries", () => {
  it("leaves out jobs only abroad, onsite or remote", () => {
    expect(passes(hard("anywhere"), job([place("India", "Pune")], "onsite", null))).toBe(false);
    expect(passes(hard("anywhere"), job([place("United Kingdom")]))).toBe(false);
  });
  it("keeps US, unstated and worldwide jobs", () => {
    expect(passes(hard("anywhere"), job([place("US", "Austin", "TX")], "onsite", null))).toBe(true);
    expect(passes(hard("anywhere"), job([place(null, "London")], "onsite", null))).toBe(true);
    expect(passes(hard("anywhere"), job([place("Poland")], "remote", "anywhere"))).toBe(true);
  });
  it("keeps abroad for someone who allows non-US jobs in their email", () => {
    const base = { hard: { locations: [], location_mode: "anywhere", workplace_allowed: ["remote"], employment_types: ["full_time"], seniority_excluded: [], pay_floor: null, max_yoe_required: null },
      rank: { missing_required_floor: 0.4, missing_required_penalty: 0.85 }, categories: [{ name: "S", description: "d" }], category_mode: { type: "weight", weights: {} },
      output: { deliver_at: "07:00", timezone: "America/New_York", channels: ["email"], include_search_summary: true } };
    expect(CriteriaConfig.parse(base).hard.non_us_ok).toBeUndefined();
    expect(CriteriaConfig.parse({ ...base, output: { ...base.output, max_non_us_per_digest: 1 } }).hard.non_us_ok).toBe(true);
    expect(passes(hard("anywhere", [], { non_us_ok: true }), job([place("Poland")]))).toBe(true);
  });
});
