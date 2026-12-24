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
export interface PlacePref { tier: "primary" | "also"; share: string; cap: boolean }
export interface GroupForm { name: string; companies: string; max: string }
export interface CriteriaForm {
  locationMode: string; locations: string; workplace: string[]; employment: string[]; levels: string[]; payFloor: string; maxYoe: string;
  categories: CategoryForm[];
  /** by place, as `placeKeys` names it */
  places: Record<string, PlacePref>;
  /** email share per category, in percent; "" = none */
  shares: Record<string, string>;
  /** category names, most wanted first; empty = no order set */
  priority: string[];
  perCompany: string;
  groups: GroupForm[];
  blockedCompanies: string;
  blockedTitles: string;
}
export const NEW_PLACE: PlacePref = { tier: "primary", share: "", cap: false };
/** Weight written for an "also open to" place, and for each step down the category order. */
const ALSO_WEIGHT = 0.85;
const ORDER_WEIGHTS = [1, 0.9, 0.8, 0.7, 0.6];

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
const lines = (text: string) => text.split("\n").map((s) => s.trim()).filter(Boolean);
export const placeKeys = (text: string): string[] => lines(text).map((l) => geoText(parseGeo(l)));
const percent = (x: number) => String(Math.round(x * 1000) / 10);
/** The stored location weight that names exactly this place (not a "remote" or "outside the US" rule). */
const weightFor = (weights: Raw[], geo: Geo) => weights.find((w) => !w.match.remote && !w.match.country_not && geoText(w.match) === geoText(geo));
const shareFor = (shares: Raw[], geo: Geo) => shares.find((s) => (s.locations as Geo[]).some((g) => geoText(g) === geoText(geo)));

const levelList = LEVELS.map((l) => l[0]) as string[];
/** The posting levels one checkbox stands for. */
const covers = (level: string): string[] => (level === "director_plus" ? ["director", "vp", "md_partner"] : level === "analyst" ? ["entry", "analyst"] : [level]);

export function toForm(raw: Raw): CriteriaForm {
  const h = raw.hard ?? {}, rank = raw.rank ?? {}, output = raw.output ?? {}, mode = raw.category_mode ?? { type: "weight", weights: {} };
  const cats = (raw.categories ?? []) as Raw[];
  // cut_manager_and_above removes these whatever the level list says, so their boxes must read as off
  const cut = (l: string) => !!h.cut_manager_and_above && (l === "manager" || l === "director_plus");
  const weights = (rank.location_weights ?? []) as Raw[];
  const order: Record<string, number> = rank.category_weights ?? (mode.type === "weight" ? mode.weights : {});
  return {
    places: Object.fromEntries(((h.locations ?? []) as Geo[]).map((g) => {
      const s = shareFor(output.location_shares ?? [], g);
      return [geoText(g), { tier: (weightFor(weights, g)?.weight ?? rank.default_location_weight ?? 1) >= 1 ? "primary" : "also", share: s ? percent(s.share) : "", cap: !!s?.cap } satisfies PlacePref];
    })),
    shares: mode.type === "mix" ? Object.fromEntries(Object.entries(mode.shares as Record<string, number>).map(([k, v]) => [k, percent(v)])) : {},
    priority: Object.keys(order).length ? cats.map((c) => c.name as string).sort((a, b) => (order[b] ?? 1) - (order[a] ?? 1)) : [],
    perCompany: String(output.max_per_company ?? 2),
    groups: ((output.company_group_caps ?? []) as Raw[]).map((g) => ({ name: g.name, companies: (g.companies as string[]).join(", "), max: String(g.max) })),
    blockedCompanies: ((h.company_block ?? []) as string[]).join("\n"),
    blockedTitles: ((h.title_exclude ?? []) as string[]).join("\n"),
    locationMode: h.location_mode ?? "anywhere",
    locations: ((h.locations ?? []) as Geo[]).map(geoText).join("\n"),
    workplace: h.workplace_allowed ?? [], employment: h.employment_types ?? [],
    levels: levelList.filter((l) => !cut(l) && !covers(l).every((s) => (h.seniority_excluded ?? []).includes(s))),
    payFloor: h.pay_floor == null ? "" : String(h.pay_floor), maxYoe: h.max_yoe_required == null ? "" : String(h.max_yoe_required),
    categories: cats.map((c) => ({ name: c.name, description: c.description, enabled: c.enabled !== false })),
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
  // the Advanced settings: a page opened before they existed doesn't send them, and then nothing about them changes
  places: z.record(z.string().max(120), z.object({ tier: z.enum(["primary", "also"]), share: z.string().trim().regex(/^(\d{1,3}(\.\d)?)?$/, "A share is a percentage."), cap: z.boolean() })).optional(),
  shares: z.record(z.string().max(60), z.string().trim().regex(/^(\d{1,3}(\.\d)?)?$/, "A share is a percentage.")).optional(),
  priority: z.array(z.string().max(60)).max(12).optional(),
  perCompany: z.string().trim().regex(/^([1-9]|10)$/, "Jobs per company is a number from 1 to 10.").optional(),
  groups: z.array(z.object({ name: z.string().trim().min(1, "Every company group needs a name.").max(60), companies: z.string().trim().min(1, "Every company group needs at least one company.").max(1000), max: z.string().trim().regex(/^([1-9]|10)$/, "A group limit is a number from 1 to 10.") })).max(8).optional(),
  blockedCompanies: z.string().max(2000).optional(),
  blockedTitles: z.string().max(2000).optional(),
});

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

export type Field = "locations" | "workplace" | "employment" | "levels" | "payFloor" | "maxYoe" | "categories" | "places" | "shares" | "perCompany" | "groups";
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
  // only a box the user changed adds or removes its levels; everything else stored stays as it was
  if (!sameSet(f.levels, was.levels)) {
    const excluded = new Set((raw.hard.seniority_excluded ?? []) as string[]);
    for (const l of levelList) if (f.levels.includes(l) !== was.levels.includes(l)) for (const s of covers(l)) if (f.levels.includes(l)) excluded.delete(s); else excluded.add(s);
    // ticking a level the manager cut was hiding lifts the cut, and keeps out everything else it covered
    if (h.cut_manager_and_above && ["manager", "director_plus"].some((l) => f.levels.includes(l))) {
      h.cut_manager_and_above = false;
      for (const l of ["manager", "director_plus"]) if (!f.levels.includes(l)) for (const s of covers(l)) excluded.add(s);
      excluded.add("staff_principal_ic");
    }
    h.seniority_excluded = [...excluded];
  }
  if (f.payFloor !== was.payFloor) h.pay_floor = f.payFloor ? Number(f.payFloor) : null;
  if (f.maxYoe !== was.maxYoe) h.max_yoe_required = f.maxYoe ? Number(f.maxYoe) : null;

  const problem = applyAdvanced(config, f, was);
  if (problem) return problem;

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

const changed = (a: unknown, b: unknown) => a !== undefined && JSON.stringify(a) !== JSON.stringify(b);
const total = (xs: string[]) => Math.round(xs.reduce((a, x) => a + Number(x), 0) * 10) / 10;

/** The Advanced settings, each written only when the user changed it. */
function applyAdvanced(config: Raw, f: z.infer<typeof FormInput>, was: CriteriaForm): Extract<Applied, { ok: false }> | null {
  const h = config.hard;
  const geos = (h.locations ?? []) as Geo[];
  if (f.places) {
    const now = geos.map((g) => ({ g, key: geoText(g), p: f.places![geoText(g)] ?? was.places[geoText(g)] ?? NEW_PLACE, old: was.places[geoText(g)] ?? NEW_PLACE }));
    const retiered = now.filter((x) => x.p.tier !== x.old.tier);
    if (retiered.length) {
      let weights = (config.rank.location_weights ?? []) as Raw[];
      for (const x of retiered) {
        weights = weights.filter((w) => w !== weightFor(weights, x.g));
        weights.push({ match: x.g, weight: x.p.tier === "also" ? ALSO_WEIGHT : 1 });
      }
      config.rank.location_weights = weights;
    }
    if (now.some((x) => x.p.share !== x.old.share || x.p.cap !== x.old.cap)) {
      const stored = (config.output.location_shares ?? []) as Raw[];
      const shared = now.filter((x) => Number(x.p.share) > 0);
      // entries for places the form doesn't list stay as they are
      const others = stored.filter((s) => !geos.some((g) => shareFor([s], g)));
      if (shared.length && total([...shared.map((x) => x.p.share), ...others.map((s) => percent(s.share))]) !== 100)
        return { ok: false, field: "places", error: "Place shares must add up to 100%, or all be empty." };
      config.output.location_shares = [...shared.map((x) => {
        const old = shareFor(stored, x.g);
        return { name: old?.name ?? x.g.city ?? x.g.state ?? x.g.country, locations: old?.locations ?? [x.g], share: Number(x.p.share) / 100, ...(x.p.cap ? { cap: true } : {}) };
      }), ...others];
    }
  }
  if (changed(f.shares, was.shares)) {
    const on = f.categories.filter((c) => c.enabled).map((c) => c.name).filter((n) => Number(f.shares![n]) > 0);
    if (!on.length) { if (config.category_mode.type === "mix") config.category_mode = { type: "weight", weights: {} }; }
    else {
      if (total(on.map((n) => f.shares![n]!)) !== 100) return { ok: false, field: "shares", error: "Category shares must add up to 100%, or all be empty." };
      config.category_mode = { type: "mix", shares: Object.fromEntries(on.map((n) => [n, Number(f.shares![n]) / 100])) };
    }
  }
  if (changed(f.priority, was.priority)) {
    const known = new Set(f.categories.map((c) => c.name));
    const order = f.priority!.filter((n) => known.has(n));
    if (order.length) config.rank.category_weights = Object.fromEntries(order.map((n, i) => [n, ORDER_WEIGHTS[i] ?? 0.5]));
    else delete config.rank.category_weights;
  }
  if (changed(f.perCompany, was.perCompany)) config.output.max_per_company = Number(f.perCompany);
  if (changed(f.groups, was.groups)) config.output.company_group_caps = f.groups!.map((g) => ({ name: g.name, companies: g.companies.split(/[,\n]/).map((x) => x.trim()).filter(Boolean), max: Number(g.max) }));
  if (f.blockedCompanies !== undefined && lines(f.blockedCompanies).join("\n") !== was.blockedCompanies) h.company_block = lines(f.blockedCompanies);
  if (f.blockedTitles !== undefined && lines(f.blockedTitles).join("\n") !== was.blockedTitles) h.title_exclude = lines(f.blockedTitles);
  return null;
}

/** Settings that shape this user's results but have no control on the page: listed so nothing acts on them unseen. */
export function otherSettings(raw: Raw): string[] {
  const h = raw.hard ?? {}, rank = raw.rank ?? {};
  const listed = ((h.locations ?? []) as Geo[]).map((g) => geoText(g));
  const out: string[] = [];
  if (h.locations_excluded?.length) out.push(`Places left out: ${(h.locations_excluded as Geo[]).map(geoText).join("; ")}`);
  const prefs = ((rank.location_weights ?? []) as Raw[]).filter((w) => w.match.remote || w.match.country_not || !listed.includes(geoText(w.match)))
    .map((w) => `${w.match.remote ? "remote" : w.match.country_not ? `outside ${w.match.country_not}` : geoText(w.match)} ×${w.weight}`);
  if (prefs.length) out.push(`Ranking weight by place: ${prefs.join(", ")}`);
  if (rank.company_boost) out.push(`Companies ranked higher: ${Object.keys(rank.company_boost).join(", ")}`);
  if (raw.output?.max_non_us_per_digest != null) out.push(`Jobs outside the US per email: at most ${raw.output.max_non_us_per_digest}`);
  for (const c of (raw.categories ?? []) as Raw[]) {
    const rules = (c.title_include?.length && c.tags_source !== "derived" ? 1 : 0) + (c.title_exclude?.length ?? 0) + (c.company_exclude?.length ?? 0) + (c.title_exclude_unless_company ? 1 : 0) + (c.title_needs_duties ? 1 : 0);
    if (rules) out.push(`“${c.name}” also has ${rules} title or company rule${rules === 1 ? "" : "s"} set up by hand`);
  }
  return out;
}
