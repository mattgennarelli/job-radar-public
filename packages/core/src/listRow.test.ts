import { describe, expect, it } from "vitest";
import { fromListRow, listRequirements, LIST_TEXT_PATTERN } from "./listRow.js";
import { dealbreaker } from "./scoring.js";
import { languageGate, type CheckedReq } from "./verify.js";

const pattern = new RegExp(LIST_TEXT_PATTERN, "i");
/** every phrasing the two text rules react to */
const RULE_TEXTS = [
  "Fluent Korean and English", "Native Japanese speaker", "Business-level Mandarin", "Written and spoken German", "Spanish language skills",
  "Right to work in the UK", "Work authorization in Canada", "Eligible to work in Germany", "Visa: Australia", "Permanent resident of Singapore", "EU citizenship",
  "Are excited about shipping", "Passion for the mission", "Enthusiastic", "Eager to learn", "Self-starter", "Self starter", "Highly motivated", "Self-motivated",
  "Bias toward action", "Take full ownership", "Take responsibility for results", "Owns outcomes", "Owning the results", "Ownership mindset", "Sense of ownership",
  "Growth mindset", "Thrives in ambiguity", "Comfortable with ambiguity", "Enjoy figuring things out", "Figuring things out", "Intellectually curious", "Curiosity",
  "Team player", "Culture fit", "Cultural fit", "Love of learning", "Care deeply", "Scrappy", "Hungry",
  "Proficiency in Microsoft Office", "Excel and PowerPoint", "Google Workspace", "Outlook",
  "Series 7 license", "SIE exam", "Active secret clearance", "TS/SCI", "US citizen", "Licensed CPA",
];

describe("compact list rows", () => {
  it("send the text of every requirement a text rule can act on", () => {
    for (const text of RULE_TEXTS) {
      const req = { type: "required", kind: "other", status: "not_met", text, cited: [], note: "" } as CheckedReq;
      const gated = languageGate([{ ...req, status: "met" }], "")[0]!;
      const acts = gated.status !== "met" || gated.kind === "soft" || !!dealbreaker([req]);
      if (acts) expect(pattern.test(text), text).toBe(true);
    }
  });

  it("rebuild the same verdicts the full requirements give", () => {
    const reqs = listRequirements(["m", "p", "u", ["m", "other", "Fluent Korean"], ["n", "license", null], ["m", "other", "Team player"]], "I speak English");
    expect(reqs.map((r) => [r.status, r.kind])).toEqual([["met", "other"], ["partial", "other"], ["unclear", "other"], ["not_met", "other"], ["not_met", "license"], ["met", "soft"]]);
    expect(dealbreaker(reqs)).not.toBeNull();
  });

  it("fill in the fields an empty row leaves out", () => {
    const v = fromListRow({ id: "a", at: 0, co: "Co", t: "T", seen: 0 }, "");
    expect(v).toMatchObject({ status: "new", notes: null, link_url: null, facts: { locations: [], yoe_min: null }, vr: { category: "Other", requirements: [] } });
  });
});
