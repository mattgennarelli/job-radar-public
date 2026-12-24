import { describe, expect, it } from "vitest";
import { categoryAdmits, cleanTitles, deriveCategorySearch, titlePattern } from "./index.js";

const hit = (phrase: string, title: string) => new RegExp(titlePattern(phrase), "i").test(title);
const vocab = [{ tag: "software_engineering", n: 6000 }, { tag: "operations", n: 4000 }, { tag: "ai_engineering", n: 300 }];
const says = (tags: string[], titles: string[]) => async () => JSON.stringify({ tags, titles });
const cat = { name: "Software Engineer", description: "Forward Deployed Engineer, AI Engineer, Full Stack Engineer" };

describe("title patterns", () => {
  it("match whole words with any spacing or hyphen, singular or plural", () => {
    expect(hit("full stack engineer", "Senior Full-Stack Engineer, Payments")).toBe(true);
    expect(hit("full stack engineer", "Fullstack Engineers")).toBe(true);
    expect(hit("ai engineer", "Thai Engineer")).toBe(false);
    expect(hit("engineer", "Engineering Manager")).toBe(false);
    expect(hit("c++ engineer", "C++ Engineer")).toBe(true);
    expect(hit("sales analyst", "Sales Analyst")).toBe(true);
  });
  it("only words are used, so a supplied pattern is inert", () => {
    expect(titlePattern("(a+)+$ .*")).not.toContain(".*");
    expect(cleanTitles(["ai engineers", "data scientist", "x", 7], cat)).toEqual(["ai engineers"]);      // never a title the user didn't write
  });
});

describe("deriveCategorySearch", () => {
  it("specific tags win and broad ones are dropped, with no title rule", async () => {
    expect(await deriveCategorySearch(says(["software_engineering", "ai_engineering", "made_up"], ["ai engineer"]), vocab, cat)).toEqual({ tags: ["ai_engineering"], titles: [] });
  });
  it("all tags too broad: kept together with the titles the user listed", async () => {
    expect(await deriveCategorySearch(says(["software_engineering"], ["AI Engineer", "Full Stack Engineer"]), vocab, cat)).toEqual({ tags: ["software_engineering"], titles: ["ai engineer", "full stack engineer"] });
  });
  it("no tag fits: titles alone; no titles either: nothing usable", async () => {
    expect(await deriveCategorySearch(says([], ["AI Engineer"]), vocab, cat)).toEqual({ tags: [], titles: ["ai engineer"] });
    expect(await deriveCategorySearch(says(["operations"], []), vocab, { name: "Business", description: "Business" })).toEqual({ tags: [], titles: [] });
  });
});

describe("categoryAdmits", () => {
  const gated = { function_tags: ["software_engineering"], tags_source: "derived" as const, title_include: [titlePattern("ai engineer")] };
  it("a title-gated category needs tag and title; with no tags, the title alone", () => {
    expect(categoryAdmits(gated, ["software_engineering"], "AI Engineer")).toBe(true);
    expect(categoryAdmits(gated, ["software_engineering"], "Backend Engineer")).toBe(false);
    expect(categoryAdmits(gated, ["sales"], "AI Engineer")).toBe(false);
    expect(categoryAdmits({ ...gated, function_tags: [] }, ["sales"], "AI Engineer")).toBe(true);
  });
  it("hand-written title rules do not change which postings are graded", () => {
    expect(categoryAdmits({ ...gated, tags_source: "manual" }, ["software_engineering"], "Backend Engineer")).toBe(true);
  });
});
