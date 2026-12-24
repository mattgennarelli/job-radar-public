import { describe, expect, it } from "vitest";
import { levelMultiplier } from "./ranking.js";

describe("level-match multiplier (candidate level from YOE)", () => {
  it("entry-level candidate: early-career / associate / I-II titles x1.2, senior_ic x0.8, others neutral", () => {
    expect(levelMultiplier(0.8, { seniority: "unknown" }, "Deployed Engineer (Early Career- SF)")).toBe(1.2);
    expect(levelMultiplier(0.8, { seniority: "associate" }, "Solutions Consultant")).toBe(1.2);
    expect(levelMultiplier(0.8, { seniority: "unknown" }, "Software Engineer II")).toBe(1.2);
    expect(levelMultiplier(0.8, { seniority: "unknown" }, "New Grad Software Engineer")).toBe(1.2);
    expect(levelMultiplier(0.8, { seniority: "senior_ic" }, "Senior Forward Deployed Engineer")).toBe(0.8);
    expect(levelMultiplier(0.8, { seniority: "unknown" }, "Forward Deployed Engineer")).toBe(1);
  });
  it("neutral without a candidate level or for experienced candidates", () => {
    expect(levelMultiplier(null, { seniority: "senior_ic" }, "Senior X")).toBe(1);
    expect(levelMultiplier(5, { seniority: "associate" }, "Associate X")).toBe(1);
  });
});
