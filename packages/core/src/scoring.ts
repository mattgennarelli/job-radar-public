import type { CriteriaConfig } from "./criteria.js";
import type { PostingFacts } from "./facts.js";
import type { CategoryFit, LevelFit } from "./verify.js";
import { multipliers, type ReqStatus } from "./rank.js";
import { isStale, postedInfo } from "./ranking.js";
import { effectiveSeniority, requiredYoe, seniorAssociateExempt, statedYoe } from "./filters.js";
import type { Seniority } from "./facts.js";

const DAY = 864e5;
type Req = { text?: string; type: "required" | "preferred"; status: ReqStatus; kind?: string };

/** preferred (non-soft) share: met=1, partial=0.5; null when the posting lists none. */
export function preferredShare(reqs: Req[]): number | null {
  const r = reqs.filter((q) => q.type === "preferred" && q.kind !== "soft");
  return r.length ? r.reduce((a, q) => a + (q.status === "met" ? 1 : q.status === "partial" ? 0.5 : 0), 0) / r.length : null;
}

/** Requirements whose ❌ ends it: a licence / certification the candidate lacks, a language, a clearance, years beyond the user's own cut. */
const DEALBREAKER_TEXT = /\b(licen[sc]e[ds]?|series\s?\d+|sie exam|clearance|ts\/sci|secret clearance|citizen(ship)?|work authori[sz]ation|fluen\w*|native|bilingual)\b/i;
const YEARS_IN_TEXT = /(\d+)\s*\+?\s*(?:-\s*\d+\s*)?years?/i;
export function dealbreaker(reqs: Req[], opts: { maxYoe?: number | null } = {}): string | null {
  for (const q of reqs) {
    if (q.type !== "required" || q.kind === "soft" || q.status !== "not_met") continue;
    if (q.kind === "license" || q.kind === "cert" && /required|must|licen[sc]/i.test(q.text ?? "") || DEALBREAKER_TEXT.test(q.text ?? "")) return q.text ?? "required license / certification";
    if (q.kind === "yoe" && opts.maxYoe != null) { const n = Number((q.text ?? "").match(YEARS_IN_TEXT)?.[1]); if (n > opts.maxYoe) return q.text ?? "years beyond your cut"; }
  }
  return null;
}

/** Laplace-smoothed share: (met + 0.5·partial + 1) / (n + 2), so one lucky or one failed item does not read as 100% / 0%. */
const smooth = (r: Req[]) => (r.reduce((a, q) => a + (q.status === "met" ? 1 : q.status === "partial" ? 0.5 : 0), 0) + 1) / (r.length + 2);
/** Smoothed share of the CHECKED required items met (❓ left out of the denominator: unknown is not a fail). null when none were checked. Used for the eligibility gate only. */
export function checkedRequiredShare(reqs: Req[]): number | null {
  const r = reqs.filter((q) => q.type === "required" && q.kind !== "soft" && q.status !== "unclear");
  return r.length ? smooth(r) : null;
}
/** Smoothed share of all required items, ❓ counted as not met (the score). null when the posting lists none. */
export function smoothedRequiredShare(reqs: Req[]): number | null {
  const r = reqs.filter((q) => q.type === "required" && q.kind !== "soft");
  return r.length ? smooth(r) : null;
}

const LEVEL_RANK: Record<Seniority, number> = { intern: 0, entry: 1, analyst: 2, associate: 3, senior_associate: 4, senior_ic: 5, manager: 5, vp: 6, staff_principal_ic: 6, director: 7, md_partner: 8, unknown: NaN };
const worse = (a: LevelFit, b: LevelFit): LevelFit => (a === "over" || b === "over" ? "over" : a === "stretch" || b === "stretch" ? "stretch" : "match");
/**
 * level_fit from the posting's facts (code): extracted seniority against the user's level (their requested levels, else their YOE), and stated / title-implied years
 * against their YOE (<= 1 year above = match, <= 2 = stretch, more = over). Worst of the two. null when the posting has neither a seniority nor years, so the model's judgment is used.
 */
export function levelFitFromFacts(hard: Pick<CriteriaConfig["hard"], "levels_requested">, facts: PostingFacts, title: string, candidateYoe: number | null | undefined): LevelFit | null {
  const out: LevelFit[] = [];
  const sr = LEVEL_RANK[effectiveSeniority(facts.seniority, title) as Seniority];
  if (!Number.isNaN(sr) && sr != null) {
    const req = hard.levels_requested?.length ? Math.max(...hard.levels_requested.map((l) => LEVEL_RANK[l]).filter((n) => !Number.isNaN(n))) : candidateYoe == null ? null : candidateYoe < 2 ? 3 : candidateYoe < 4 ? 4 : candidateYoe < 7 ? 5 : 6;
    if (req != null) out.push(sr <= req ? "match" : sr - req === 1 ? "stretch" : "over");
  }
  if (candidateYoe != null) {
    const need = seniorAssociateExempt(hard, facts.seniority, title) ? statedYoe(facts as never) : requiredYoe(facts as never, title)?.yoe ?? null;
    if (need != null) out.push(need - candidateYoe <= 1 ? "match" : need - candidateYoe <= 2 ? "stretch" : "over");
  }
  return out.length ? out.reduce(worse) : null;
}

export interface ScoreInput {
  fit: number; category_fit?: CategoryFit | null; level_fit?: LevelFit | null;
  company: string; category: string; facts: PostingFacts; reqs: Req[];
  posted: string | null; anchor: Date; now: Date; location?: string | null; title?: string; similarity?: number | null; candidateYoe?: number | null;
}
export type Ineligible = "category_none" | "required_share" | "dealbreaker" | "too_old" | "deadline_passed";
export interface ScoreParts {
  req_share: number | null; pref_share: number | null; /** where level_fit came from */ level_source: "code" | "model"; level_fit: LevelFit; base: number; category: number; level: number; recency: number; deadline: number; prefs: number; fit_tiebreak: number;
}
export interface Scored2 { eligible: boolean; reason?: Ineligible; detail?: string; score: number; parts: ScoreParts }

/** Eligibility (code, hard): category_fit != none, enough of the required items met, and no ❌ on a dealbreaker. */
export function eligibility(crit: Pick<CriteriaConfig, "rank" | "hard">, i: Pick<ScoreInput, "category_fit" | "reqs" | "facts" | "posted" | "anchor" | "now">): { ok: true } | { ok: false; reason: Ineligible; detail: string } {
  const sc = crit.rank.scoring!;
  if ((i.category_fit ?? "core") === "none") return { ok: false, reason: "category_none", detail: "not this field" };
  const share = checkedRequiredShare(i.reqs);                       // ❓ is out of the denominator here: unknown is not a fail
  if (share != null && share < sc.min_required_share - 1e-9) return { ok: false, reason: "required_share", detail: `${Math.round(share * 100)}% of the checked required items met < ${Math.round(sc.min_required_share * 100)}%` };
  const d = dealbreaker(i.reqs, { maxYoe: crit.hard.max_yoe_required });
  if (d) return { ok: false, reason: "dealbreaker", detail: d };
  const age = postedInfo(i.posted, i.anchor).ageDays;
  if (isStale(age, i.facts.deadline, i.now, crit.rank.max_age_days ?? 180)) return { ok: false, reason: "too_old", detail: `${age}d old > ${crit.rank.max_age_days ?? 180}d` };
  return { ok: true };
}

/** Half-life decay 0.5^(age / half_life_days), times the boost for postings up to boost_days old; unknown age is 1. */
export function recencyFactor(ageDays: number | null, r: { boost_days: number; boost: number; half_life_days: number }): number {
  if (ageDays == null) return 1;
  const decay = Math.pow(0.5, Math.max(0, ageDays) / r.half_life_days);
  return Math.round(decay * (ageDays <= r.boost_days ? r.boost : 1) * 1000) / 1000;
}

/**
 * Score (code): base = weighted sum of the required / preferred / similarity features (0-100), times the category_fit and level_fit
 * multipliers, a recency and a deadline factor, and the user's existing preference multipliers (seniority, location, pay, start, company, category weight).
 * The model's 0-100 fit only breaks ties (1e-4 of its value). There is no tier: order and display use the score and "X of Y requirements met".
 */
export function scoreV2(crit: Pick<CriteriaConfig, "rank" | "hard" | "category_mode">, i: ScoreInput): Scored2 {
  const sc = crit.rank.scoring!;
  const el = eligibility(crit, i);
  const w = sc.weights, wsum = w.required + w.preferred + w.similarity || 1;
  const req = smoothedRequiredShare(i.reqs), pref = preferredShare(i.reqs);
  const base = (100 * (w.required * (req ?? sc.unknown_share) + w.preferred * (pref ?? sc.unknown_share) + w.similarity * (i.similarity ?? 0))) / wsum;
  const category = (i.category_fit ?? "core") === "adjacent" ? sc.category_fit.adjacent : sc.category_fit.core;
  const fromFacts = levelFitFromFacts(crit.hard, i.facts, i.title ?? "", i.candidateYoe);
  const lf: LevelFit = fromFacts ?? i.level_fit ?? "match";
  const level = lf === "over" ? sc.level_fit.over : lf === "stretch" ? sc.level_fit.stretch : sc.level_fit.match;
  const age = postedInfo(i.posted, i.anchor).ageDays;
  const recency = recencyFactor(age, sc.recency);
  const dl = i.facts.deadline ? Math.ceil((new Date(`${i.facts.deadline}T23:59:59Z`).getTime() - i.now.getTime()) / DAY) : null;
  const deadline = dl != null && dl >= 0 && dl <= sc.deadline.within_days ? sc.deadline.boost : 1;
  const m = multipliers(crit.rank, { company: i.company, facts: i.facts, reqs: i.reqs, locationHint: `${i.location ?? ""} ${i.title ?? ""}` });
  const catW = crit.rank.category_weights?.[i.category] ?? (crit.category_mode.type === "weight" ? (crit.category_mode.weights[i.category] ?? 1) : 1);
  const prefs = m.seniority * m.location * m.pay * m.start * m.company * catW;
  const fit_tiebreak = Math.max(0, Math.min(100, i.fit)) * 1e-4;
  const score = Math.round(base * category * level * recency * deadline * prefs * 100) / 100 + fit_tiebreak;
  const parts = { req_share: req, pref_share: pref, level_source: (fromFacts ? "code" : "model") as "code" | "model", level_fit: lf, base: Math.round(base * 10) / 10, category, level, recency, deadline, prefs: Math.round(prefs * 1000) / 1000, fit_tiebreak };
  return el.ok ? { eligible: true, score, parts } : { eligible: false, reason: el.reason, detail: el.detail, score, parts };
}
