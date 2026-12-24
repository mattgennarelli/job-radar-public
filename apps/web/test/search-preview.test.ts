/** The review step's count: jobs that also pass the user's own location, level and pay filters, scaled from a sample. */
import { describe, expect, it, vi } from "vitest";
import { saveCriteria } from "@/lib/save-criteria";
import { applyForm, EMPTY_CONFIG, toForm } from "@/lib/criteria-form";

vi.mock("server-only", () => ({}));

const facts = (city: string, pay: number, seniority = "analyst") => ({ seniority, employment_type: "full_time", workplace: "onsite", remote_scope: null, deadline: null,
  locations: [{ city, state: "IL", country: "US" }], pay_min: pay, pay_max: pay, pay_period: "year", pay_currency: "USD", yoe_min: null, yoe_text: null, function_tags: ["planning"] });

const preview = async (total: number, rows: ReturnType<typeof facts>[]) => {
  const db = {
    from: () => ({ select: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
    rpc: async (name: string) => ({ error: null, data: name === "web_tag_vocabulary" ? [{ tag: "planning", n: 100 }] : { total, rows: rows.map((f) => ({ title: "Planner", facts: f })) } }),
  };
  const form = { ...toForm(EMPTY_CONFIG), locationMode: "local_only", locations: "Springfield, IL", payFloor: "60000", levels: ["analyst"], categories: [{ name: "Planning", description: "planning", enabled: true }] };
  const out = await saveCriteria(db as never, "u", form, { version: 0, confirmed: false, llm: async () => JSON.stringify({ tags: ["planning"], titles: [] }) });
  if (!out.review) throw new Error(JSON.stringify(out));
  return out.review[0]!;
};

describe("level checkboxes", () => {
  it("store real posting levels, and survive a round trip", () => {
    const off = { ...toForm(EMPTY_CONFIG), levels: ["associate", "senior_associate", "manager"], categories: [{ name: "Planning", description: "planning", enabled: true }] };
    const out = applyForm(EMPTY_CONFIG, off);
    expect(out.ok && out.config.hard.seniority_excluded.sort()).toEqual(["analyst", "director", "entry", "intern", "md_partner", "vp"]);
    expect(out.ok && toForm(out.config).levels).toEqual(off.levels);
  });
});

describe("search preview", () => {
  const rows = [facts("Springfield", 70000), facts("Riverton", 70000), facts("Springfield", 50000), facts("Springfield", 70000, "director")];
  it("counts only what passes location, pay and level", async () => expect((await preview(4, rows)).open).toBe(1));
  it("scales a sample and warns on the filtered number, not the raw one", async () => {
    const wide = await preview(8000, rows);
    expect(wide.open).toBe(2000);
    expect(wide.warning).toMatch(/wide search/);
    expect((await preview(4000, rows)).warning).toBeUndefined();         // 4,000 postings, 1,000 that fit
  });
});

describe("when setting up a category fails", () => {
  const save = async (vocabulary: { data: unknown; error: unknown }, llm: () => Promise<string>) => {
    const db = { from: () => ({ select: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }), rpc: async () => vocabulary };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const form = { ...toForm(EMPTY_CONFIG), categories: [{ name: "Planning", description: "planning", enabled: true }] };
    const out = await saveCriteria(db as never, "u", form, { version: 0, confirmed: false, llm });
    const logged = log.mock.calls.flat().join(" ");
    log.mockRestore();
    return { out, logged };
  };
  it("says it is temporary and logs the database's reason", async () => {
    const { out, logged } = await save({ data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } }, async () => "{}");
    expect(out.error).toMatch(/temporarily unavailable.*try again in a minute/);
    expect(logged).toMatch(/tag vocabulary failed: 57014 canceling statement/);
  });
  it("does not blame the description when the model can't be reached", async () => {
    const { out, logged } = await save({ data: [{ tag: "planning", n: 100 }], error: null }, async () => { throw Object.assign(new Error("invalid x-api-key"), { status: 401 }); });
    expect(out.error).toMatch(/temporarily unavailable/);
    expect(logged).toMatch(/model call failed: Error 401 invalid x-api-key/);
  });
});
