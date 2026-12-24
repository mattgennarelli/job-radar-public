/** The review screen's data: what was read from the resume, as the user corrects it. Pure functions. */
import { z } from "zod/v4";

export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_RESUME_CHARS = 40_000;

const text = z.string().max(300).transform((s) => s.trim());
export const Draft = z.object({
  name: text, summary: z.string().max(2000).transform((s) => s.trim()),
  roles: z.array(z.object({ title: text, employer: text, start: text, end: text, note: text, kind: z.enum(["work", "internship", "other"]) })).max(40),
  education: z.array(z.object({ school: text, degree: text, field: text, year: text })).max(20),
  skills: z.array(text).max(200),
  certifications: z.array(z.object({ name: text, status: text })).max(40),
});
export type Draft = z.infer<typeof Draft>;

const str = (v: unknown) => (typeof v === "string" ? v.slice(0, 300) : typeof v === "number" ? String(v) : "");
const kindOf = (v: unknown) => (v === "internship" ? "internship" as const : !v || v === "work" ? "work" as const : "other" as const);
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);

/** A stored or freshly parsed profile -> editable draft. Missing things stay empty; nothing is filled in. */
export function toDraft(parsed: unknown): Draft {
  const p = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  return {
    name: str(p.name), summary: typeof p.summary === "string" ? p.summary.slice(0, 2000) : "",
    roles: list(p.experience).slice(0, 40).map((r) => ({ title: str(r.title), employer: str(r.employer), start: str(r.start), end: str(r.end), note: str(r.note), kind: kindOf(r.kind) })),
    education: list(p.education).slice(0, 20).map((e) => ({ school: str(e.school), degree: str(e.degree), field: str(e.field), year: str(e.year) })),
    skills: (Array.isArray(p.skills) ? p.skills : []).map(str).filter(Boolean).slice(0, 200),
    certifications: list(p.certifications).slice(0, 40).map((c) => ({ name: str(c.name), status: str(c.status) })),
  };
}

/** The reviewed draft over the stored profile: fields the screen doesn't show (experience credits, exclusions) are kept. */
export function mergeDraft(existing: unknown, d: Draft): Record<string, unknown> {
  const keep = (existing && typeof existing === "object" ? existing : {}) as Record<string, unknown>;
  return {
    ...keep, yoe_credits: keep.yoe_credits ?? [],
    name: d.name || null, summary: d.summary || undefined,
    experience: d.roles.filter((r) => r.title || r.employer), education: d.education.filter((e) => e.school || e.degree),
    skills: d.skills.filter(Boolean), certifications: d.certifications.filter((c) => c.name),
  };
}
