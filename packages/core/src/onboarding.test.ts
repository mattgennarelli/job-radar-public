import { describe, expect, it } from "vitest";
import { deriveCategoryTags, specificTags } from "./onboarding.js";

const vocab = [{ tag: "operations", n: 10531 }, { tag: "supply_chain", n: 648 }, { tag: "forecasting", n: 64 }, { tag: "edge", n: 1500 }];

describe("category tags", () => {
  it("drops tags on more open postings than the limit (default 1500, configurable)", () => {
    expect(specificTags(vocab).map((v) => v.tag)).toEqual(["supply_chain", "forecasting", "edge"]);
    expect(specificTags(vocab, "100").map((v) => v.tag)).toEqual(["forecasting"]);
    expect(specificTags(vocab, "").length).toBe(3);
  });
  it("never offers a broad tag to the model, and drops it if the model answers with one anyway", async () => {
    let asked = "";
    const tags = await deriveCategoryTags(async (_s, user) => { asked = user; return '{"tags":["operations","forecasting","made_up"]}'; }, specificTags(vocab), { name: "Planning", description: "d" });
    expect(asked).not.toContain("operations:");
    expect(tags).toEqual(["forecasting"]);
  });
});
