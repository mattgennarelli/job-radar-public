/**
 * The plain-English criteria form. The form changes only what it shows: every other field of the stored config is carried
 * over untouched, and a setting the user didn't change keeps its stored value exactly. Pure functions.
 */
import { CriteriaConfig } from "@job-radar/core";
import { z } from "zod/v4";

export const WORKPLACES = [["onsite", "In the office"], ["hybrid", "Hybrid"], ["remote", "Remote"]] as const;
export const EMPLOYMENT = [["full_time", "Full time"], ["internship", "Internship"], ["contract", "Contract"], ["part_time", "Part time"]] as const;
export const LEVELS = [["intern", "Intern"], ["analyst", "Analyst / entry"], ["associate", "Associate"], ["senior_associate", "Senior associate"], ["manager", "Manager"], ["director_plus", "Director and above"]] as const;
export const LOCATION_MODES = [["local_only", "Only in my places"], ["local_or_remote_anywhere", "My places, or remote from anywhere"], ["anywhere", "Anywhere"]] as const;

type Geo = { city?: string; state?: string; country?: string };
type Raw = Record<string, any>;
export interface CategoryForm { name: string; description: string; enabled: boolean }
export interface CriteriaForm {
  locationMode: string; locations: string; workplace: string[]; employment: string[]; levels: string[]; payFloor: string; maxYoe: string;
  categories: CategoryForm[];
}

/** A new account starts with no filters at all: nothing the user didn't state. */
export const EMPTY_CONFIG: Raw = {
  hard: { locations: [], location_mode: "anywhere", workplace_allowed: WORKPLACES.map((w) => w[0]), employment_types: EMPLOYMENT.map((e) => e[0]), seniority_excluded: [], pay_floor: null, max_yoe_required: null },
  rank: { missing_required_penalty: 0.85, missing_required_floor: 0.4 },
  categories: [],
  category_mode: { type: "weight", weights: {} },
  output: { deliver_at: "07:00", timezone: "America/New_York", channels: ["email", "dashboard"], include_search_summary: true },
};

const geoText = (g: Geo) => [g.city, g.state, g.country].filter(Boolean).join(", ");
function parseGeo(line: string): Geo {
  const [a, b, c] = line.split(",").map((s) => s.trim()).filter(Boolean);
  if (b) return { city: a!, state: b, ...(c ? { country: c } : {}) };
  if (/^(us|usa|uk)$/i.test(a!)) return { country: a!.toUpperCase() };
  return /^[A-Z]{2}$/.test(a!) ? { state: a! } : { city: a! };
}
const levelList = LEVELS.map((l) => l[0]) as string[];

export function toForm(raw: Raw): CriteriaForm {
  const h = raw.hard ?? {};
  return {
    locationMode: h.location_mode ?? "anywhere",
    locations: ((h.locations ?? []) as Geo[]).map(geoText).join("\n"),
    workplace: h.workplace_allowed ?? [], employment: h.employment_types ?? [],
    levels: levelList.filter((l) => !(h.seniority_excluded ?? []).includes(l)),
    payFloor: h.pay_floor == null ? "" : String(h.pay_floor), maxYoe: h.max_yoe_required == null ? "" : String(h.max_yoe_required),
    categories: ((raw.categories ?? []) as Raw[]).map((c) => ({ name: c.name, description: c.description, enabled: c.enabled !== false })),
  };
}

export const FormInput = z.object({
  locationMode: z.enum(["local_only", "local_or_remote_anywhere", "anywhere"]),
  locations: z.string().max(3000),
  workplace: z.array(z.string()).min(1, "Pick at least one workplace."),
  employment: z.array(z.string()).min(1, "Pick at least one employment type."),
  levels: z.array(z.string()).min(1, "Pick at least one level."),
  payFloor: z.string().trim().regex(/^\d{0,8}$/, "Pay floor is a yearly number, digits only."),
  maxYoe: z.string().trim().regex(/^(\d{1,2}(\.\d)?)?$/, "Experience is a number of years."),
  categories: z.array(z.object({ name: z.string().trim().min(1, "Every category needs a name.").max(60), description: z.string().trim().min(1, "Every category needs a description.").max(1500), enabled: z.boolean() })).max(12),
});

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

export type Field = "locations" | "workplace" | "employment" | "levels" | "payFloor" | "maxYoe" | "categories";
export type Applied = { ok: true; config: Raw } | { ok: false; error: string; field?: Field };

/** How the "My places" box is understood, shown under it as the user types. */
export const readPlaces = (text: string): string[] => text.split("\n").map((s) => s.trim()).filter(Boolean).map((l) => {
  const g = parseGeo(l);
  return g.city ? `${g.city}${g.state ? `, ${g.state}` : ""}${g.country ? `, ${g.country}` : ""}` : g.state ? `anywhere in ${g.state}` : `anywhere in ${g.country}`;
});

export function applyForm(raw: Raw, input: unknown): Applied {
  const parsed = FormInput.safeParse(input);
  if (!parsed.success) { const issue = parsed.error.issues[0]!; return { ok: false, error: issue.code === "too_big" ? "That text is too long. Shorten it and save again." : issue.message, field: issue.path[0] as Field }; }
  const f = parsed.data, was = toForm(raw), config: Raw = structuredClone(raw);
  const h = config.hard;
  if (f.locationMode !== was.locationMode) h.location_mode = f.locationMode;
  const lines = f.locations.split("\n").map((s) => s.trim()).filter(Boolean);
  if (lines.join("\n") !== was.locations) {
    const known = new Map(((raw.hard.locations ?? []) as Geo[]).map((g) => [geoText(g), g]));
    h.locations = lines.map((l) => known.get(l) ?? parseGeo(l));
  }
  if (h.location_mode !== "anywhere" && !h.locations.length) return { ok: false, error: "Add at least one place, or choose Anywhere.", field: "locations" };
  if (!sameSet(f.workplace, was.workplace)) h.workplace_allowed = f.workplace;
  if (!sameSet(f.employment, was.employment)) h.employment_types = f.employment;
  if (!sameSet(f.levels, was.levels)) h.seniority_excluded = [
    ...((raw.hard.seniority_excluded ?? []) as string[]).filter((l) => !levelList.includes(l)),       // levels the form doesn't list stay
    ...levelList.filter((l) => !f.levels.includes(l)),
  ];
  if (f.payFloor !== was.payFloor) h.pay_floor = f.payFloor ? Number(f.payFloor) : null;
  if (f.maxYoe !== was.maxYoe) h.max_yoe_required = f.maxYoe ? Number(f.maxYoe) : null;

  const names = f.categories.map((c) => c.name.toLowerCase());
  if (new Set(names).size !== names.length) return { ok: false, error: "Two categories have the same name. Rename one.", field: "categories" };
  if (!f.categories.some((c) => c.enabled)) return { ok: false, error: f.categories.length ? "Turn on at least one category." : "Add at least one category first: press “Add a category” and describe the work you want.", field: "categories" };
  const stored = (raw.categories ?? []) as Raw[];
  if (stored.some((c) => !f.categories.some((x) => x.name === c.name))) return { ok: false, error: "Categories can be turned off, not removed or renamed.", field: "categories" };
  config.categories = f.categories.map((c) => {
    const old = stored.find((x) => x.name === c.name);
    if (!old) return { name: c.name, description: c.description, enabled: c.enabled, function_tags: [], tags_source: "derived" };
    const next = { ...old };
    if (c.description !== old.description) next.description = c.description;
    if (c.enabled !== (old.enabled !== false)) next.enabled = c.enabled;
    return next;
  });

  const valid = CriteriaConfig.safeParse(config);
  if (!valid.success) {
    const issue = valid.error.issues[0]!;
    return { ok: false, error: /at least one category/.test(issue.message) ? "Keep at least one category turned on." : "Some of these settings can't be saved. Reload the page and try again." };
  }
  return { ok: true, config };
}
