import { candidateYoe, ParsedProfile, parseRoleDate } from "@job-radar/core";
import { describe, expect, it } from "vitest";
import { applyForm, EMPTY_CONFIG, toForm } from "@/lib/criteria-form";
import { mergeDraft, toDraft } from "@/lib/profile-form";

const stored = {
  ...EMPTY_CONFIG,
  hard: { ...EMPTY_CONFIG.hard, locations: [{ city: "Springfield", state: "IL", country: "US" }], location_mode: "local_only", seniority_excluded: ["vp_hidden_level"].slice(1), company_block: ["Initech"], title_exclude: ["sales"] },
  rank: { ...EMPTY_CONFIG.rank, company_boost: { Contoso: 1.2 } },
  categories: [{ name: "Planning", description: "Planning roles", function_tags: ["planning"], company_exclude: ["staffing"] }],
  output: { ...EMPTY_CONFIG.output, verify_cap: 40, daily_max: 7 },
  note: "kept",
};

describe("criteria form", () => {
  it("saving an unchanged form changes nothing", () => {
    expect(applyForm(stored, toForm(stored))).toEqual({ ok: true, config: stored });
  });

  it("changes only what the user changed; fields the form doesn't show survive", () => {
    const form = toForm(stored);
    const r = applyForm(stored, { ...form, payFloor: "90000", locations: `${form.locations}\nAustin, TX` });
    if (!r.ok) throw new Error(r.error);
    expect(r.config.hard).toEqual({ ...stored.hard, pay_floor: 90000, locations: [stored.hard.locations[0], { city: "Austin", state: "TX" }] });
    expect({ ...r.config, hard: 0 }).toEqual({ ...stored, hard: 0 });
  });

  it.each([
    ["no workplace", { workplace: [] }],
    ["an unknown workplace", { workplace: ["moon"] }],
    ["a pay floor that isn't a number", { payFloor: "lots" }],
    ["local only with no places", { locations: "" }],
    ["every category off", { categories: [{ name: "Planning", description: "Planning roles", enabled: false }] }],
    ["a removed category", { categories: [{ name: "Other", description: "x", enabled: true }] }],
    ["a blank description", { categories: [{ name: "Planning", description: " ", enabled: true }] }],
    ["an unknown location mode", { locationMode: "everywhere" }],
  ])("rejects %s", (_name, change) => {
    expect(applyForm(stored, { ...toForm(stored), ...change })).toMatchObject({ ok: false });
  });

  it("an empty account starts with no filters", () => {
    const r = applyForm(EMPTY_CONFIG, { ...toForm(EMPTY_CONFIG), categories: [{ name: "Planning", description: "Planning roles", enabled: true }] });
    if (!r.ok) throw new Error(r.error);
    expect(r.config.hard).toEqual(EMPTY_CONFIG.hard);
  });
});

describe("experience from reviewed dates", () => {
  const asOf = new Date("2026-12-01T00:00:00Z");
  const yoe = (profile: object, text = "") => candidateYoe(text, ParsedProfile.parse(profile), asOf);
  const role = (start: string, end: string, employer = "Example Co") => ({ title: "Analyst", employer, start, end });

  it("reads the usual date spellings", () => {
    for (const d of ["Feb 2025", "February 2025", "Feb. 2025", "2025-02", "02/2025"]) expect(parseRoleDate(d, "start")?.toISOString()).toBe("2025-02-01T00:00:00.000Z");
    expect(parseRoleDate("summer", "start")).toBeNull();
    expect(parseRoleDate("13/2025", "start")).toBeNull();
  });

  it("counts overlaps once, includes the end month, adds credits, and ignores the text layout", () => {
    const experience = [role("Jan 2024", "Dec 2024"), role("Jul 2024", "Dec 2024", "Side Co")];
    expect(yoe({ experience }, "EXPERIENCE\nAnalyst | Old — Jan 2010 – Present")).toBe(1);
    expect(yoe({ experience, yoe_credits: [{ reason: "masters", years: 1 }] })).toBe(2);
    expect(yoe({ experience, yoe_exclude: ["side co"] })).toBe(1);
    expect(yoe({ experience: [role("Jan 2026", "Present")] })).toBe(0.9);
  });

  it("counts jobs and internships, not projects or activities, and respects exclusions", () => {
    const experience = [{ ...role("Jan 2025", "Dec 2025"), kind: "work" }, { ...role("Jan 2020", "Dec 2020", "A Project"), kind: "other" }, { ...role("Jan 2022", "Dec 2022", "Big Co"), title: "Tax Intern, Summer", kind: "internship" }];
    expect(yoe({ experience })).toBe(2);
    expect(yoe({ experience, yoe_exclude: ["Intern |"] })).toBe(1);
  });

  it("falls back to the text only when the profile has no dated role", () => {
    expect(yoe({}, "EXPERIENCE\nAnalyst | Co — Jan 2025 – Dec 2025")).toBe(1);
  });
});

describe("profile review", () => {
  it("keeps fields the screen doesn't show", () => {
    const existing = { yoe_credits: [{ reason: "masters", years: 1 }], yoe_exclude: ["club"], custom: 5, experience: [] };
    const draft = toDraft({ name: "A", experience: [{ title: "Analyst", employer: "Co", start: "Jan 2025", end: null }] });
    expect(mergeDraft(existing, draft)).toMatchObject({ yoe_credits: existing.yoe_credits, yoe_exclude: ["club"], custom: 5, experience: [{ title: "Analyst", end: "" }] });
  });
});
