import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { seedUser } from "../src/users.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>, id = "";
const resume = "Sam Rivera\nSpringfield, IL | sam@example.test | 555-0134\n\nEXPERIENCE\nAnalyst | Example Co, Jan 2025 - Present\n• Built C++ forecasting tools, cut error 3.5%\n\nEDUCATION\nState University, BS 2024";
const parsed = {
  name: "Sam Rivera", summary: "Analyst.", yoe_credits: [], yoe_exclude: [],
  experience: [{ title: "Analyst", employer: "Example Co", start: "Jan 2025", end: "Present", note: "" }, { title: "Clerk", employer: "Old Co", start: "2022", end: "2023", note: null }],
  education: [{ school: "State University", degree: "BS" }], skills: ["C++", "Excel"], certifications: [],
};
beforeAll(async () => {
  ({ pool, stop } = await startTestDb());
  id = await seedUser(pool, { email: "v@test.example", timezone: "UTC", plan: "free", resumeText: resume, parsedProfile: parsed, criteria: JSON.parse(readFileSync(new URL("../../../data/fixtures/engine_criteria.json", import.meta.url), "utf8")) });
}, 60_000);
afterAll(() => stop());

/** version after writing the change over the baseline, minus the version of the baseline */
async function bumps(text: string, profile: object): Promise<number> {
  const set = async (t: string, p: object) => (await pool.query<{ version: number }>("update profiles set resume_text=$2, parsed_profile=$3 where user_id=$1 returning version", [id, t, JSON.stringify(p)])).rows[0]!.version;
  const before = await set(resume, parsed);
  return (await set(text, profile)) - before;
}

describe("profile version (what re-grades jobs)", () => {
  it.each([
    ["name and summary", resume, { ...parsed, name: "Samuel Rivera", summary: "Different." }],
    ["contact lines in the resume", resume.replace("Sam Rivera", "Samuel Rivera").replace("555-0134", "555-0177"), parsed],
    ["spacing, bullets and capitals", resume.replace("• Built", "-   built").replace(/\n\n/g, "\n"), parsed],
    ["order of roles and skills, empty fields, the default kind", resume, { ...parsed, skills: ["Excel", "C++"], certifications: undefined, experience: [{ ...parsed.experience[1], note: "" }, { ...parsed.experience[0], kind: "work" }] }],
  ])("ignores %s", async (_name, text, profile) => {
    expect(await bumps(text, profile)).toBe(0);
  });

  it.each([
    ["a role date", resume, { ...parsed, experience: [{ ...parsed.experience[0], start: "Jan 2024" }, parsed.experience[1]] }],
    ["a role's type", resume, { ...parsed, experience: [{ ...parsed.experience[0], kind: "other" }, parsed.experience[1]] }],
    ["education", resume, { ...parsed, education: [{ school: "State University", degree: "MS" }] }],
    ["skills", resume, { ...parsed, skills: ["C#", "Excel"] }],
    ["certifications", resume, { ...parsed, certifications: [{ name: "CPA", status: "held" }] }],
    ["experience credits", resume, { ...parsed, yoe_credits: [{ reason: "masters", years: 1 }] }],
    ["experience exclusions", resume, { ...parsed, yoe_exclude: ["Intern |"] }],
    ["a resume bullet", resume.replace("3.5%", "35%"), parsed],
  ])("bumps for %s", async (_name, text, profile) => {
    expect(await bumps(text, profile)).toBe(1);
  });
});
