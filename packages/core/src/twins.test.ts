import { describe, expect, it } from "vitest";
import { originalPosted, sameJob } from "./twins.js";

const p = (company: string, title: string, location: string | null) => ({ company, title, location });

describe("sameJob (reposts)", () => {
  it("matches a repost, whatever the company is spelled like", () => {
    expect(sameJob(p("lakeviewhealth.com", "Dock Planning Analyst", "NYC"), p("Lakeview Health", "Dock Planning Analyst", "NYC"))).toBe(true);
    expect(sameJob(p("Shiftline", "Tide Analyst - Summer 2027 Graduates", "New York City, NY"), p("Shiftline", "Tide Analyst – Summer 2027 Graduates", "New York City, NY"))).toBe(true);
  });
  it("tolerates an office list that shrank or grew", () => {
    expect(sameJob(p("Litware", "Advisory SA", "Boston, MA; Dallas, TX; Chicago, IL"), p("Litware", "Advisory SA", "Boston, MA; Chicago, IL"))).toBe(true);
    expect(sameJob(p("Cratewise", "Strategy and Ops", "San Francisco"), p("Cratewise", "Strategy and Ops", "San Francisco and New York City"))).toBe(true);
  });
  it("keeps different places, titles and companies apart", () => {
    expect(sameJob(p("Baseten", "FDE", "San Francisco; Remote; Toronto"), p("Baseten", "FDE", "London"))).toBe(false);
    expect(sameJob(p("A", "Analyst", "NYC"), p("A", "Senior Analyst", "NYC"))).toBe(false);
    expect(sameJob(p("A", "Analyst", "NYC"), p("B", "Analyst", "NYC"))).toBe(false);
    expect(sameJob(p("A", "Analyst", null), p("A", "Analyst", "NYC"))).toBe(false);
  });
});

describe("originalPosted", () => {
  const seen = new Date("2026-12-10T00:00:00Z");
  it("takes the earliest date, resolving relative strings against when they were read", () => {
    expect(originalPosted([{ posted: "2026-12-08T00:00:00Z", last_seen: seen }, { posted: "Posted 20 Days Ago", last_seen: seen }])).toBe("2026-11-20T00:00:00.000Z");
    expect(originalPosted([{ posted: null, last_seen: seen }])).toBeNull();
  });
});
