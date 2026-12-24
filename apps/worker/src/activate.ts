import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { ParsedProfile, RESUME_SYSTEM, candidateYoe } from "@job-radar/core";
import type pg from "pg";
import type { TagLLM } from "./tags-derive.js";

/**
 * Activating a paused user in two gated steps (one command, run twice):
 *   activate --user=K --resume=FILE --email=E --sheet=ID            parse resume -> show profile -> dry-run (rolled back) -> STOP for approval
 *   activate --user=K --confirm                                     apply the staged profile/email/sheet, verify, send the first digest, fill the Sheet
 * Everything between the two runs is staged in out/activation/K.json; nothing is sent or written to a Sheet before --confirm.
 */
export interface Staged { key: string; email: string; sheetId: string; resumeText: string; parsedProfile: Record<string, unknown>; candidateYoe: number; stagedAt: string }

export const stagedPath = (outRoot: string, key: string) => `${outRoot}/activation/${key}.json`;

export function readResume(file: string): string {
  if (!existsSync(file)) throw new Error(`resume file not found: ${file}`);
  if (/\.pdf$/i.test(file)) return execFileSync("pdftotext", ["-layout", file, "-"], { encoding: "utf8" });
  return readFileSync(file, "utf8");
}


export async function parseResume(llm: TagLLM, resumeText: string): Promise<Record<string, unknown>> {
  const text = await llm(RESUME_SYSTEM, resumeText.slice(0, 20000));
  try { return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch { throw new Error("could not parse the model's resume JSON; try again"); }
}

/** Stage: parse the resume, keep the credits already agreed for this user (e.g. a master's counts as a year), write the staged file. */
export async function stageActivation(pool: pg.Pool, o: { key: string; email: string; sheetId: string; resumeFile: string; outRoot: string; llm: TagLLM }): Promise<Staged> {
  const resumeText = readResume(o.resumeFile);
  const parsed = await parseResume(o.llm, resumeText);
  const existing = (await pool.query<{ parsed_profile: Record<string, unknown> }>("select p.parsed_profile from users u join profiles p on p.user_id=u.id where u.email = $1 or u.email like $2", [o.email, `${o.key}@dryrun.%`])).rows[0]?.parsed_profile ?? {};
  const parsedProfile = ParsedProfile.parse({ ...parsed, yoe_credits: (existing as { yoe_credits?: unknown[] }).yoe_credits ?? [], yoe_exclude: (existing as { yoe_exclude?: unknown[] }).yoe_exclude });
  const staged: Staged = { key: o.key, email: o.email, sheetId: o.sheetId, resumeText, parsedProfile, candidateYoe: Number(candidateYoe(resumeText, parsedProfile).toFixed(2)), stagedAt: new Date().toISOString() };
  mkdirSync(`${o.outRoot}/activation`, { recursive: true });
  writeFileSync(stagedPath(o.outRoot, o.key), JSON.stringify(staged, null, 2));
  return staged;
}

export function describeProfile(s: Staged): string {
  const p = s.parsedProfile as { name?: string; summary?: string; education?: { school?: string; degree?: string; field?: string; year?: string }[]; experience?: { employer?: string; title?: string; start?: string; end?: string }[]; skills?: string[]; certifications?: { name?: string; status?: string }[]; yoe_credits?: { reason: string; years: number }[] };
  return [
    `PROFILE for ${s.email} (sheet ${s.sheetId})`,
    p.name ? `Name: ${p.name}` : "", p.summary ? `Summary: ${p.summary}` : "",
    `Experience used for matching: ~${s.candidateYoe} years (credits: ${(p.yoe_credits ?? []).map((c) => `${c.reason} = ${c.years}y`).join(", ") || "none"})`,
    ...(p.education ?? []).map((e) => `Education: ${[e.degree, e.field].filter(Boolean).join(" ")} — ${e.school ?? ""} ${e.year ?? ""}`.trim()),
    ...(p.experience ?? []).map((e) => `Role: ${e.title ?? ""} — ${e.employer ?? ""} (${e.start ?? "?"} to ${e.end ?? "?"})`),
    ...(p.certifications ?? []).map((c) => `Cert: ${c.name} (${c.status ?? "?"})`),
    p.skills?.length ? `Skills: ${p.skills.join(", ")}` : "",
  ].filter(Boolean).join("\n");
}
