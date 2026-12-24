import { describe, expect, it } from "vitest";
import { dayKey, dayLabel } from "@/lib/days";
import { fitRest, fitTotal } from "@/lib/fit";

describe("day headings", () => {
  it("uses the user's time zone, not the server's", () => {
    expect(dayKey("2026-12-24T03:00:00Z", "America/Chicago")).toBe("2026-12-23");
    expect(dayKey("2026-12-24T03:00:00Z", "Europe/London")).toBe("2026-12-24");
    expect(dayKey("2026-12-24T03:00:00Z", "not/a-zone")).toBe("2026-12-24");
  });
  it("names today, yesterday and older days", () => {
    expect([dayLabel("2026-12-24", "2026-12-24"), dayLabel("2026-12-23", "2026-12-24"), dayLabel("2026-12-22", "2026-12-24")]).toEqual(["Found today", "Found yesterday", "Found Tuesday, December 22"]);
    expect(dayLabel("2025-12-31", "2026-01-05")).toBe("Found Wednesday, December 31, 2025");
  });
  it("says what isn't met", () => {
    const f = { met: 1, partial: 1, not_met: 0, unclear: 1 };
    expect([fitTotal(f), fitRest(f)]).toEqual([3, "1 partly, 1 not shown"]);
  });
});
