import type { z } from "zod/v4";
import type { ParsedProfile } from "./criteria.js";

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const MON = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
const RANGE = new RegExp(`${MON}\\s+(\\d{4})\\s*[–—-]\\s*(?:${MON}\\s+(\\d{4})|(present|current|now))`, "i");
const HEADING = /^[A-Z][A-Z &/,'-]{3,}$/;

export interface ExperienceEntry { line: string; start: Date; end: Date; months: number }

/** Dated entries under the resume's EXPERIENCE heading ("Title | Company — Feb 2025 – Nov 2025"). Deterministic; no model. */
export function experienceEntries(resumeText: string, asOf = new Date()): ExperienceEntry[] {
  const out: ExperienceEntry[] = [];
  let inExp = false;
  for (const raw of resumeText.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (HEADING.test(line)) { inExp = /^(PROFESSIONAL |WORK )?EXPERIENCE$/.test(line); continue; }
    if (!inExp || line.startsWith("•") || line.startsWith("-")) continue;
    const m = line.match(RANGE);
    if (!m) continue;
    const start = new Date(Date.UTC(Number(m[2]), MONTHS[m[1]!.toLowerCase()]!, 1));
    const end = m[5] ? asOf : new Date(Date.UTC(Number(m[4]), MONTHS[m[3]!.toLowerCase()]! + 1, 1));
    if (end > start) out.push({ line, start, end, months: (end.getTime() - start.getTime()) / (30.44 * 864e5) });
  }
  return out;
}

export interface Role { title?: string | null; employer?: string | null; start?: string | null; end?: string | null; kind?: string | null }

/** Jobs and internships count. A role without a kind (typed by the user, or from before kinds existed) is a job. */
export const isWork = (r: Role) => !r?.kind || r.kind === "work" || r.kind === "internship";

/** A date as written on a resume: "Feb 2025", "February 2025", "2025-02", "02/2025", "2025" or "Present". End dates include their month (or year). */
export function parseRoleDate(text: string | null | undefined, edge: "start" | "end", asOf = new Date()): Date | null {
  const t = (text ?? "").trim().toLowerCase();
  if (edge === "end" && /^(present|current|now)$/.test(t)) return asOf;
  let year: number, month: number | null = null, m: RegExpMatchArray | null;
  if ((m = t.match(new RegExp(`^${MON}\\s*,?\\s*(\\d{4})$`)))) { month = MONTHS[m[1]!]!; year = Number(m[2]); }
  else if ((m = t.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/))) { year = Number(m[1]); month = Number(m[2]) - 1; }
  else if ((m = t.match(/^(\d{1,2})\/(\d{4})$/))) { month = Number(m[1]) - 1; year = Number(m[2]); }
  else if ((m = t.match(/^(\d{4})$/))) year = Number(m[1]);
  else return null;
  if (month != null && (month < 0 || month > 11)) return null;
  return new Date(Date.UTC(year, edge === "start" ? (month ?? 0) : (month ?? 11) + 1, 1));
}

/** Work roles of a parsed profile with usable dates. Projects, activities and entries matching `yoe_exclude` are left out. */
export function datedRoles(parsed: z.infer<typeof ParsedProfile>, asOf = new Date()): { role: Role; start: Date; end: Date }[] {
  const p = parsed as { experience?: Role[]; yoe_exclude?: string[] };
  const skip = (p.yoe_exclude ?? []).map((s) => s.toLowerCase());
  return (Array.isArray(p.experience) ? p.experience : []).flatMap((role) => {
    const start = parseRoleDate(role?.start, "start", asOf), end = parseRoleDate(role?.end, "end", asOf);
    // exclusions are written against "Title | Company"; an internship also matches "intern | company" whatever its title says
    const labels = [`${role?.title ?? ""} | ${role?.employer ?? ""}`, ...(role?.kind === "internship" ? [`intern | ${role.employer ?? ""}`] : [])].map((l) => l.toLowerCase());
    return isWork(role) && start && end && end > start && !skip.some((s) => labels.some((l) => l.includes(s))) ? [{ role, start, end: end > asOf ? asOf : end }] : [];
  });
}

/**
 * Candidate's years of experience: the union of dated experience entries (overlaps counted once), skipping entries a user marks as
 * not counting (`parsed_profile.yoe_exclude`), plus `yoe_credits`. Rounded to 0.1 year.
 * Dates come from the parsed (user-reviewed) roles; the resume text is read only when the profile has no dated roles at all.
 */
export function candidateYoe(resumeText: string, parsed: z.infer<typeof ParsedProfile>, asOf = new Date()): number {
  const skip = ((parsed as { yoe_exclude?: string[] }).yoe_exclude ?? []).map((s) => s.toLowerCase());
  const roles = (parsed as { experience?: Role[] }).experience;
  const fromProfile = Array.isArray(roles) && roles.some((r) => parseRoleDate(r?.start, "start", asOf));
  const entries = fromProfile ? datedRoles(parsed, asOf) : experienceEntries(resumeText, asOf).filter((e) => !skip.some((s) => e.line.toLowerCase().includes(s)));
  return totalYears(entries, parsed.yoe_credits);
}

/** Union of the date ranges (overlaps counted once) plus credited years, rounded to 0.1. */
export function totalYears(entries: { start: Date; end: Date }[], credits: { years: number }[] = []): number {
  const spans = entries.map((e) => [e.start.getTime(), e.end.getTime()] as const).sort((a, b) => a[0] - b[0]);
  let ms = 0, curS = -1, curE = -1;
  for (const [s, e] of spans) { if (s > curE) { if (curE > 0) ms += curE - curS; curS = s; curE = e; } else curE = Math.max(curE, e); }
  if (curE > 0) ms += curE - curS;
  return Math.round((ms / (365.25 * 864e5) + credits.reduce((a, c) => a + c.years, 0)) * 10) / 10;
}
