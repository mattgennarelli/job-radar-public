import { describe, expect, it, vi } from "vitest";
import { applyPatch } from "@/lib/assist";
import { applyForm, EMPTY_CONFIG, otherSettings, toForm, type CriteriaForm } from "@/lib/criteria-form";
import { saveCriteria } from "@/lib/save-criteria";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/matches", () => ({ loadGroups: async () => [] }));

const stored = () => ({ ...structuredClone(EMPTY_CONFIG),
  hard: { ...structuredClone(EMPTY_CONFIG.hard), location_mode: "local_only", locations: [{ city: "Boston", state: "MA" }, { city: "Albany", state: "NY" }], seniority_excluded: ["intern"], cut_manager_and_above: true, title_exclude: ["Sales"] },
  categories: [{ name: "Planning", description: "planning", function_tags: ["planning"], tags_source: "manual", title_exclude: ["\\btax\\b"] }, { name: "Ops", description: "ops", function_tags: ["operations"], tags_source: "manual" }],
  category_mode: { type: "mix", shares: { Planning: 0.6, Ops: 0.4 } },
  output: { ...EMPTY_CONFIG.output, location_shares: [{ name: "Boston", locations: [{ city: "Boston", state: "MA" }], share: 0.7 }, { name: "Albany", locations: [{ city: "Albany", state: "NY" }], share: 0.3, cap: true }] },
});
const save = (edit: (f: CriteriaForm) => void, raw = stored()) => {
  const form = toForm(raw); edit(form);
  const out = applyForm(raw, JSON.parse(JSON.stringify(form)));
  if (!out.ok) throw new Error(out.error);
  return out.config;
};

describe("a manager-and-above cut", () => {
  it("shows the levels it removes as unticked", () => expect(toForm(stored()).levels).toEqual(["analyst", "associate", "senior_associate"]));
  it("survives a save, with or without other level changes", () => {
    for (const out of [save(() => {}), save((f) => (f.payFloor = "1")), save((f) => (f.levels = f.levels.filter((l) => l !== "analyst")))]) {
      expect(out.hard.cut_manager_and_above).toBe(true);
      expect(out.hard.seniority_excluded).not.toContain("manager");
    }
  });
  it("is lifted only for the level the user ticks", () => {
    const out = save((f) => f.levels.push("manager"));
    expect(out.hard.cut_manager_and_above).toBe(false);
    expect(out.hard.seniority_excluded).toEqual(expect.arrayContaining(["director", "vp", "md_partner", "staff_principal_ic"]));
    expect(out.hard.seniority_excluded).not.toContain("manager");
    expect(toForm(out).levels).toContain("manager");
    expect(toForm(out).levels).not.toContain("director_plus");
  });
});

describe("advanced settings", () => {
  it("show what is stored, and saving them unchanged changes nothing", () => {
    expect(toForm(stored())).toMatchObject({ places: { "Boston, MA": { tier: "primary", share: "70", cap: false }, "Albany, NY": { tier: "primary", share: "30", cap: true } },
      shares: { Planning: "60", Ops: "40" }, priority: [], perCompany: "2", blockedTitles: "Sales" });
    expect(save(() => {})).toEqual(stored());
    expect(otherSettings(stored())).toEqual(["“Planning” also has 1 title or company rule set up by hand"]);
  });
  it("leave everything alone when an older page doesn't send them", () => {
    const { places, shares, priority, perCompany, groups, blockedCompanies, blockedTitles, ...old } = toForm(stored());
    const out = applyForm(stored(), old);
    expect(out.ok && out.config).toEqual(stored());
  });
  it("write tiers, order, groups and exclusions to the fields matching already reads", () => {
    const out = save((f) => { f.places["Albany, NY"]!.tier = "also"; f.priority = ["Ops", "Planning"]; f.perCompany = "1"; f.groups = [{ name: "Big", companies: "Acme, Globex", max: "2" }]; f.blockedCompanies = "Initech\n"; });
    expect(out.rank.location_weights).toEqual([{ match: { city: "Albany", state: "NY" }, weight: 0.85 }]);
    expect(out.rank.category_weights).toEqual({ Ops: 1, Planning: 0.9 });
    expect(out.category_mode).toEqual(stored().category_mode);                 // order and shares live together
    expect(out.output.max_per_company).toBe(1);
    expect(out.output.company_group_caps).toEqual([{ name: "Big", companies: ["Acme", "Globex"], max: 2 }]);
    expect(out.hard.company_block).toEqual(["Initech"]);
    expect(toForm(out).priority).toEqual(["Ops", "Planning"]);
  });
  it("want shares that add up", () => {
    const f = toForm(stored()); f.shares.Ops = "10";
    expect(applyForm(stored(), f)).toMatchObject({ ok: false, field: "shares" });
    f.shares = {}; const out = applyForm(stored(), f);
    expect(out.ok && out.config.category_mode).toEqual({ type: "weight", weights: {} });
  });
});

describe("anything else", () => {
  it("applies a proposal to the form and says what changes", () => {
    const got = applyPatch(toForm(stored()), { places: [{ place: "Boston", share: 80 }, { place: "Hartford, CT", tier: "also" }], perCompany: 1, blockTitles: ["contract", "sales"], order: ["ops", "Nonsense"] })!;
    expect(got.form.locations).toBe("Boston, MA\nAlbany, NY\nHartford, CT");
    expect(got.form.places["Hartford, CT"]).toMatchObject({ tier: "also" });
    expect(got.form.blockedTitles).toBe("Sales\ncontract");
    expect(got.form.priority).toEqual(["Ops", "Planning"]);
    expect(got.changes).toContain("Most from one company in one email: 2 → 1");
  });
  it("gives the other places the rest of a share, so it can be saved", () => {
    const form = toForm(stored()); form.places = {};
    const got = applyPatch(form, { places: [{ place: "Albany, NY", share: 30, cap: true }] })!;
    expect(got.form.places["Boston, MA"]!.share).toBe("70");
    expect(applyForm(stored(), got.form).ok).toBe(true);
  });
  it("refuses anything outside the shape", () => expect(applyPatch(toForm(stored()), { perCompany: 500 })).toBeNull());
});

describe("rewording a hand-tagged category", () => {
  const run = async (reviewed?: { name: string; description: string; tags: string[]; keep?: boolean }[]) => {
    let written: any;
    process.env.WEB_WRITE_SECRET = "test";
    const raw = stored();
    const db = {
      from: (t: string) => ({ select: () => ({ maybeSingle: async () => ({ data: t === "criteria" ? { config: raw, version: 1 } : null, error: null }) }) }),
      rpc: async (name: string, args?: any) => {
        if (name === "web_save_criteria") { written = JSON.parse(args.p_payload).config; return { error: null }; }
        if (name === "web_tag_vocabulary") return { error: null, data: [{ tag: "planning", n: 50 }, { tag: "forecasting", n: 40 }] };
        if (name === "web_quota_left") return { error: null, data: [] };
        return { error: null, data: { total: 0, rows: [] } };
      },
    };
    const f = toForm(raw); f.categories[0]!.description = "forecasting";
    f.locationMode = "local_only";
    const out = await saveCriteria(db as never, "u", f, { version: 1, confirmed: true, llm: async () => JSON.stringify({ tags: ["forecasting"], titles: [] }), reviewed });
    return { out, written };
  };
  it("shows the old tags beside the new ones before saving", async () => {
    const { out, written } = await run();
    expect(out.review?.[0]).toMatchObject({ previous: ["planning"], tags: [{ tag: "forecasting", n: 40 }] });
    expect(written).toBeUndefined();
  });
  it("keeps the old tags, or takes the new ones, as chosen; hand rules stay either way", async () => {
    const kept = (await run([{ name: "Planning", description: "forecasting", tags: ["forecasting"], keep: true }])).written.categories[0];
    expect(kept).toMatchObject({ function_tags: ["planning"], tags_source: "manual", description: "forecasting", title_exclude: ["\\btax\\b"] });
    const taken = (await run([{ name: "Planning", description: "forecasting", tags: ["forecasting"] }])).written.categories[0];
    expect(taken).toMatchObject({ function_tags: ["forecasting"], tags_source: "derived", title_exclude: ["\\btax\\b"] });
  });
});
