import { z } from "zod/v4";
import { EmploymentType, Seniority, Workplace } from "./facts.js";

const Geo = z.object({
  city: z.string().optional(),
  state: z.string().optional(),
  country: z.string().optional(),
});

const Weight = z.number().positive();

/** Unknown facts PASS hard filters. */
export const Hard = z.object({
  locations: z.array(Geo),
  location_mode: z.enum(["local_only", "local_or_remote_anywhere", "anywhere"]),
  locations_excluded: z.array(Geo).optional(),
  workplace_allowed: z.array(Workplace.exclude(["unknown"])),
  employment_types: z.array(EmploymentType.exclude(["unknown"])),
  seniority_excluded: z.array(Seniority),
  pay_floor: z.number().nullable(),
  /** currency of pay_floor; only postings whose stated pay is in this currency are compared */
  pay_currency: z.string().default("USD"),
  max_yoe_required: z.number().nullable(),
  /** Cut a posting whose stated minimum experience exceeds the candidate's own years by at least this much. null = off. */
  yoe_gap_cut: z.number().nullable().default(null),
  /** Levels the user asked for. When it includes senior_associate, a Senior Associate-grade posting skips the title/level-implied experience cut (only stated years apply). */
  levels_requested: z.array(Seniority).optional(),
  title_exclude: z.array(z.string()).optional(),
  /** Cut manager-rank and above (manager, director, VP, principal, partner levels, by extracted level or title). A title that also names a lower grade ("Associate or Manager") stays. */
  cut_manager_and_above: z.boolean().optional(),
  company_block: z.array(z.string()).optional(),
  /** keep AI-training / data-annotation gig work (cut by default) */
  include_ai_training_gigs: z.boolean().optional(),
  /** Keep foreign-only jobs when location_mode is "anywhere". Set from output.max_non_us_per_digest, not written by hand. */
  non_us_ok: z.boolean().optional(),
});

/** Stage-1 scoring (see scoring.ts). Every number is a default the user's criteria can override. */
export const Scoring = z.object({
  /** feature weights of the base score (normalised by their sum): required share is the main one, preferred small, similarity a placeholder at 0 until embeddings are in use */
  weights: z.object({ required: z.number().min(0).default(0.9), preferred: z.number().min(0).default(0.1), similarity: z.number().min(0).default(0) }).prefault({}),
  /** multipliers by the model's category_fit (none is ineligible) */
  category_fit: z.object({ core: z.number().default(1), adjacent: z.number().default(0.7) }).prefault({}),
  /** multipliers by level_fit */
  level_fit: z.object({ match: z.number().default(1), stretch: z.number().default(0.8), over: z.number().default(0.5) }).prefault({}),
  /** half-life decay: score x 0.5^(age_days / half_life_days), times `boost` for postings up to boost_days old (older than rank.max_age_days is excluded) */
  recency: z.object({ boost_days: z.number().default(7), boost: z.number().default(1.1), half_life_days: z.number().positive().default(60) }).prefault({}),
  /** boost for a deadline still ahead and within within_days (a passed deadline is excluded by the hard filters) */
  deadline: z.object({ within_days: z.number().default(14), boost: z.number().default(1.1) }).prefault({}),
  /** eligibility: minimum share of required items met (met=1, partial=0.5) */
  min_required_share: z.number().min(0).max(1).default(0.5),
  /** required / preferred share used when the posting lists none */
  unknown_share: z.number().min(0).max(1).default(0.5),
});
export type Scoring = z.infer<typeof Scoring>;

export const Rank = z.object({
  /** Stage-1 ranking (the default). An explicit null falls back to the older tiered / legacy ranking. */
  scoring: Scoring.nullable().prefault({}),
  seniority_weights: z.partialRecord(Seniority, Weight).default({}),
  location_weights: z
    .array(z.object({ match: Geo.extend({ remote: z.literal(true).optional(), /** matches postings whose every listed location is outside this country (e.g. "US") */ country_not: z.string().optional() }), weight: Weight }))
    .optional(),
  default_location_weight: Weight.optional(),
  pay_target: z.object({ min: z.number(), max: z.number() }).nullable().default(null),
  /** currency of pay_target */
  pay_currency: z.string().default("USD"),
  pay_weights: z
    .object({ in_target: Weight, not_stated: Weight, below_target: Weight })
    .default({ in_target: 1, not_stated: 1, below_target: 1 }),
  start_windows: z
    .array(z.object({ label: z.string(), from: z.string(), to: z.string(), weight: Weight }))
    .default([]),
  company_boost: z.record(z.string(), Weight).optional(),
  /** The user's order of preference between categories, as score multipliers. Works with either category_mode. */
  category_weights: z.record(z.string(), Weight).optional(),
  /**
   * Tiered ranking (default for every user; explicit null = legacy multiplicative score). Primary order is the required-match tier (share of required items met, ✅=1, 🟡=0.5):
   * `cutoffs` descending, e.g. [1, 0.75, 0.5] = A (all), B (>=75%), C (>=50%). Within a tier: a deadline inside `deadline_days` first (soonest first),
   * then recently posted (<= boost_days) over unknown over stale (>= penalty_days), then the user's preference weights (category, seniority, location,
   * company, pay, start), then the model's fit score as the final tiebreaker. The old missing-required penalty is not used in this mode.
   */
  /** Country the user lives in / prefers ("US"): picks which posting of a multi-country group is linked, and is listed first in combined locations. */
  preferred_country: z.string().nullable().default(null),
  tiering: z.object({
    cutoffs: z.array(z.number().min(0).max(1)).min(1).default([1, 0.75, 0.5]),
    deadline_days: z.number().default(14), boost_days: z.number().default(7), penalty_days: z.number().default(30),
    /** combined preference multiplier (location x seniority x start window x company) below this drops the match one tier */
    demote_below: z.number().default(0.8),
    /** Tier A needs at least this many required items actually checked (not "unclear"); fewer -> at most B */
    min_checked_for_a: z.number().int().default(3),
    /** fewer checked required items than this caps the tier at C (thin evidence) */
    min_checked_for_b: z.number().int().optional(),
  }).nullable().default({ cutoffs: [1, 0.75, 0.5], deadline_days: 14, boost_days: 7, penalty_days: 30, demote_below: 0.8, min_checked_for_a: 3 }),   // tiered ranking is the default for every user; an explicit null opts out (legacy)
  missing_required_penalty: Weight,
  missing_required_floor: Weight,
  /** A posting older than this many days with no future deadline drops one tier (tiered ranking). */
  stale_after_days: z.number().int().positive().default(90),
  /** A posting older than this many days with no future deadline is excluded outright (never used as fill). */
  max_age_days: z.number().int().positive().default(180),
});

/** `function_tags`: broad pre-filter tags drafted from the description (user-confirmed at onboarding); first = strongest signal. */
export const Category = z.object({ name: z.string().min(1), description: z.string().min(1), function_tags: z.array(z.string()).default([]),
  /** Disabled categories are kept in the config but ignored by matching, verification, and the mix. */
  enabled: z.boolean().default(true),
  /** "derived": function_tags were produced from the description by the tag deriver (re-derivable); "manual": hand-written. */
  tags_source: z.enum(["manual", "derived"]).default("manual"),
  /** Case-insensitive regexes on the posting TITLE. When set, a posting is in this category only if its title matches one (a verify result in this category with a non-matching title counts as "other"). */
  title_include: z.array(z.string()).optional(),
  /** ...and never if its title matches one of these (pure-SWE guard etc.). */
  title_exclude: z.array(z.string()).optional(),
  /** ...and never if the COMPANY matches one of these (banks, for a non-bank lending category). */
  company_exclude: z.array(z.string()).optional(),
  /** Title regexes that exclude only when the COMPANY does not match `company` (e.g. engineering titles are not consulting unless the employer is a consulting firm). */
  title_exclude_unless_company: z.object({ company: z.string(), title: z.array(z.string()) }).optional(),
  /** a title matching `title` stays in this category only when the role summary / requirements show one of the `duties` (e.g. a "Product Engineer" must carry PM duties to be AI Product); otherwise it is "other" */
  title_needs_duties: z.object({ title: z.array(z.string()), duties: z.array(z.string()) }).optional(),
});

export const CategoryMode = z.discriminatedUnion("type", [
  z.object({ type: z.literal("weight"), weights: z.record(z.string(), Weight) }),
  z.object({ type: z.literal("mix"), shares: z.record(z.string(), z.number().min(0).max(1)) }),
]);

export const Output = z.object({
  /** most NEW matches in one email (the Sheet is not capped) */
  daily_max: z.number().int().positive().default(10),
  /** most previously delivered matches (Status New / Interested) repeated under "Still open" */
  still_open_max: z.number().int().nonnegative().default(3),
  /** Deprecated: only the older (scoring: null) ranking floors on it. Stage-1 eligibility replaced it. */
  min_score: z.number().min(0).max(100).optional(),
  deliver_at: z.string().regex(/^\d{2}:\d{2}$/),
  timezone: z.string(),
  channels: z.array(z.enum(["email", "dashboard", "sheet_export"])),
  include_search_summary: z.boolean(),
  /** Max postings sent to the verify stage per run; over the cap, survivors are ranked (similarity when embeddings exist). */
  verify_cap: z.number().int().positive().default(100),
  /** Cap on how many times one match may appear as "Still open". null = no cap. */
  still_open_max_shows: z.number().int().positive().nullable().default(null),
  /** Same company + same category + summaries at least this similar (0..1) fold into one entry with "+N similar role(s)". */
  similar_summary_threshold: z.number().min(0).max(1).default(0.7),
  /** Hide jobs meeting less than this share (0..1) of their required items (✅=1, 🟡=0.5). 0 = off. */
  min_required_match: z.number().min(0).max(1).default(0),
  /** Most digest entries from one company (display name) per digest. */
  max_per_company: z.number().int().positive().default(2),
  /** Most non-US postings (every place outside the US, or UK/EMEA-scoped remote) per digest. null = no limit. */
  max_non_us_per_digest: z.number().int().nonnegative().nullable().default(null),
  /** Several employers counted as one for a cap (at most `max` per email from the whole group, new + still open). Names match whole words of the display company. */
  company_group_caps: z.array(z.object({ name: z.string().min(1), companies: z.array(z.string().min(1)).min(1), max: z.number().int().positive() })).default([]),
  /** Split of daily_max between places (0.7 / 0.3). A posting counts for the first entry it has a location in; a side that runs short is filled by the others, except by a `cap` entry, which never exceeds its share (new + still open); its overflow waits. */
  location_shares: z.array(z.object({ name: z.string().min(1), locations: z.array(Geo).min(1), share: z.number().min(0).max(1), cap: z.boolean().optional() })).default([]),
});

/** Category pre-filter. embedding_threshold: when set, a posting with no function-tag overlap still passes if its embedding is at least this cosine-similar to an enabled category description. null = tags only. */
export const Match = z.object({ embedding_threshold: z.number().min(0).max(1).nullable().default(null) });

export const CriteriaConfig = z
  .object({ hard: Hard, rank: Rank, categories: z.array(Category).min(1), category_mode: CategoryMode, output: Output, match: Match.default({ embedding_threshold: null }) })
  .superRefine((c, ctx) => {
    if (!c.categories.some((x) => x.enabled)) ctx.addIssue({ code: "custom", message: "at least one category must be enabled" });
    const names = new Set(c.categories.map((x) => x.name));
    const modeKeys = Object.keys(c.category_mode.type === "mix" ? c.category_mode.shares : c.category_mode.weights);
    for (const k of modeKeys)
      if (!names.has(k)) ctx.addIssue({ code: "custom", message: `category_mode references unknown category "${k}"` });
    if (c.category_mode.type === "mix") {
      const sum = Object.values(c.category_mode.shares).reduce((a, b) => a + b, 0);
      if (Math.abs(sum - 1) > 1e-6) ctx.addIssue({ code: "custom", message: `mix shares sum to ${sum}, expected 1` });
    }
  })
  // someone who allows a number of non-US jobs per email has asked to see them
  .transform((c) => ((c.output.max_non_us_per_digest ?? 0) > 0 ? { ...c, hard: { ...c.hard, non_us_ok: true } } : c));
export type CriteriaConfig = z.infer<typeof CriteriaConfig>;

export const enabledCategories = (c: CriteriaConfig) => c.categories.filter((x) => x.enabled);

export const YoeCredit = z.object({ reason: z.string(), years: z.number() });
/** profiles.parsed_profile — only what the resume states. */
export const ParsedProfile = z.object({
  summary: z.string().optional(),
  yoe_credits: z.array(YoeCredit).default([]),
}).passthrough();

/** Deterministic title rules of a category (code, not the model): false = the posting does not belong in this category. */
/** The verify result's role summary + requirement texts: what `title_needs_duties` is checked against. */
export function roleTextOf(v: { role_summary?: string | null; requirements?: { text?: string }[] | null }): string {
  return [v.role_summary ?? "", ...(v.requirements ?? []).map((r) => r.text ?? "")].join("\n");
}

export function categoryTitleOk(cat: { title_include?: string[]; title_exclude?: string[]; company_exclude?: string[]; title_exclude_unless_company?: { company: string; title: string[] }; title_needs_duties?: { title: string[]; duties: string[] } } | undefined, title: string, company = "", roleText?: string): boolean {
  if (!cat) return true;
  const rx = (p: string, s: string) => { try { return new RegExp(p, "i").test(s); } catch { return false; } };
  const test = (p: string) => rx(p, title);
  if (cat.title_include?.length && !cat.title_include.some(test)) return false;
  if (cat.title_exclude?.some(test)) return false;
  if (cat.company_exclude?.some((p) => rx(p, company))) return false;
  const u = cat.title_exclude_unless_company;
  if (u && u.title.some(test)) { let firm = false; try { firm = new RegExp(u.company, "i").test(company); } catch { /* no company match */ } if (!firm) return false; }
  const d = cat.title_needs_duties;
  if (d && roleText != null && d.title.some(test) && !d.duties.some((p) => rx(p, roleText))) return false;
  return true;
}
