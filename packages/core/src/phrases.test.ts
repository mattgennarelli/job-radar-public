import { describe, expect, it } from "vitest";
import { containsPhrase } from "./phrases.js";

describe("excluded words", () => {
  it.each([["Internal Audit Associate", "intern", false], ["Summer Interns", "intern", true], ["Journey Labs", "EY", false], ["EY-Parthenon", "EY", true],
    ["Investment Banking Analyst", "investment banking", true], ["Investment Bankers", "Investment Banker", true], ["IB Associate, TMT", "IB Associate", true], ["Anything", "  -  ", false]])("%s / %s", (text, phrase, hit) =>
    expect(containsPhrase(text, [phrase])).toBe(hit));
});
