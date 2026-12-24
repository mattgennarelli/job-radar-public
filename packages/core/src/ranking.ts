import type { CriteriaConfig } from "./criteria.js";
import type { PostingFacts } from "./facts.js";
import { finalScore, multipliers, requiredShare, type ReqStatus } from "./rank.js";
import { scoreV2, type ScoreParts } from "./scoring.js";
import type { CategoryFit, LevelFit } from "./verify.js";

const DAY = 864e5;

export interface PostedInfo { date: Date | null; ageDays: number | null; label: string }
/** Posting date as the ATS states it. Workday-style relative strings ("Posted 5 Days Ago") are converted against `anchor` (when the ATS was read); "30+ Days Ago" stays "30+ days". */
export function postedInfo(posted: string | null, anchor: Date): PostedInfo {
  const none = { date: null, ageDays: null, label: "" };
  if (!posted) return none;
  const t = posted.trim();
  const rel = t.match(/(\d+)\s*(\+)?\s*days?\s+ago/i);
  if (rel) {
    if (rel[2]) return { date: null, ageDays: Number(rel[1]), label: `${rel[1]}+ days` };
    const d = new Date(anchor.getTime() - Number(rel[1]) * DAY);
    return { date: d, ageDays: Number(rel[1]), label: fmt(d) };
  }
  if (/today|just posted|hours?\s+ago/i.test(t)) return { date: anchor, ageDays: 0, label: fmt(anchor) };
  if (/yesterday/i.test(t)) { const d = new Date(anchor.getTime() - DAY); return { date: d, ageDays: 1, label: fmt(d) }; }
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return none;
  return { date: d, ageDays: Math.max(0, Math.floor((anchor.getTime() - d.getTime()) / DAY)), label: fmt(d) };
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fmt = (d: Date) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;

export type Tier = "A" | "B" | "C";
export interface RankInput {
  fit: number; company: string; category: string; facts: PostingFacts;
  reqs: { type: "required" | "preferred"; status: ReqStatus; kind?: string }[];
  posted: string | null; anchor: Date; now: Date;
  /** title + candidate YOE enable the level-match multiplier (entry-level candidate favors early-career postings) */
  title?: string; candidateYoe?: number | null;
  /** the posting's own location text (non-US remote detection) */
  location?: string | null;
  /** stage-1 model judgments (absent on results verified before they existed: read as core / match) and the optional similarity feature */
  category_fit?: CategoryFit | null; level_fit?: LevelFit | null; similarity?: number | null;
}
export interface Ranked { score: number; tier: Tier | null; share: number | null; /** stage-1 only */ eligible?: boolean; reason?: string; detail?: string; parts?: ScoreParts }

/** Tier of a required-share given descending cutoffs: first cutoff met = A, second = B, ... */
export function tierOf(share: number | null, cutoffs: number[]): Tier {
  if (share == null) return "C";
  const i = cutoffs.findIndex((c) => share >= c - 1e-9);
  return (["A", "B", "C"] as const)[Math.min(i < 0 ? cutoffs.length : i, 2)]!;
}

/**
 * The single number every stage sorts by. Legacy mode: fit x multipliers (incl. the missing-required penalty). Tiered mode: a mixed-radix
 * composite so the order is strictly lexicographic: tier, deadline soon, recency, preference weights, fit. `fit` itself stays in verify_result.
 */
const ENTRY_TITLE = /\b(early[\s-]career|new[\s-]grad(?:uate)?|entry[\s-]level|associate|junior|graduate|apprentice|(?:engineer|analyst|developer|specialist|consultant|strategist|manager)\s+(?:I|II|1|2))\b|\b(?:I|II)\s*$/i;
/** Candidate level from YOE: under 2 years = entry. Entry candidate: entry-matching postings x1.2, senior_ic x0.8; otherwise neutral. */
export function levelMultiplier(candidateYoe: number | null | undefined, facts: Pick<PostingFacts, "seniority">, title = ""): number {
  if (candidateYoe == null || candidateYoe >= 2) return 1;
  if (["intern", "entry", "analyst", "associate"].includes(facts.seniority) || ENTRY_TITLE.test(title)) return 1.2;
  if (facts.seniority === "senior_ic") return 0.8;
  return 1;
}

/**
 * The tier shown and sorted on: required-share tier, then (1) Tier A needs `min_checked_for_a` required items actually checked (not unclear),
 * (2) a combined preference multiplier (location x seniority x start x company) under `demote_below` drops it one tier.
 */
export function finalTier(t: NonNullable<CriteriaConfig["rank"]["tiering"]>, share: number | null, reqs: RankInput["reqs"], pref: { location: number; seniority: number; start: number; company: number }, stale = false): Tier {
  let tier = tierOf(share, t.cutoffs);
  const checked = reqs.filter((q) => q.type === "required" && q.kind !== "soft" && q.status !== "unclear").length;
  if (tier === "A" && checked < t.min_checked_for_a) tier = "B";
  if (checked < (t.min_checked_for_b ?? 2) && (tier === "A" || tier === "B")) tier = "C";          // thin evidence never ranks above C
  if (pref.location * pref.seniority * pref.start * pref.company < t.demote_below) tier = tier === "A" ? "B" : "C";
  if (stale) tier = tier === "A" ? "B" : "C";
  return tier;
}

/** Older than `staleAfterDays` and no deadline still ahead. */
export function isStale(ageDays: number | null, deadline: string | null | undefined, now: Date, staleAfterDays: number): boolean {
  if (ageDays == null || ageDays <= staleAfterDays) return false;
  if (deadline && new Date(`${deadline}T23:59:59Z`).getTime() >= now.getTime()) return false;
  return true;
}

export function rankScore(crit: Pick<CriteriaConfig, "rank" | "category_mode"> & Partial<Pick<CriteriaConfig, "hard">>, i: RankInput): Ranked {
  if (crit.rank.scoring) {
    const r = scoreV2({ rank: crit.rank, category_mode: crit.category_mode, hard: crit.hard ?? ({ max_yoe_required: null } as never) }, i);
    return { score: r.score, tier: null, share: r.parts.req_share, eligible: r.eligible, reason: r.reason, detail: r.detail, parts: r.parts };
  }
  const m = multipliers(crit.rank, { company: i.company, facts: i.facts, reqs: i.reqs, locationHint: `${i.location ?? ""} ${i.title ?? ""}` });
  const share = requiredShare(i.reqs);
  const t = crit.rank.tiering;
  if (!t) return { score: finalScore(i.fit, m), tier: null, share };
  const ageDays = postedInfo(i.posted, i.anchor).ageDays;
  const stale = isStale(ageDays, i.facts.deadline, i.now, crit.rank.stale_after_days ?? 90);
  const tier = finalTier(t, share, i.reqs, m, stale);
  const tierN = { A: 2, B: 1, C: 0 }[tier];
  const dl = i.facts.deadline ? Math.ceil((new Date(`${i.facts.deadline}T23:59:59Z`).getTime() - i.now.getTime()) / DAY) : null;
  const dlRank = dl != null && dl >= 0 && dl <= t.deadline_days ? t.deadline_days + 1 - dl : 0;
  const age = postedInfo(i.posted, i.anchor).ageDays;
  const rec = age == null ? 1 : age <= t.boost_days ? 2 : age >= t.penalty_days ? 0 : 1;
  const catW = crit.rank.category_weights?.[i.category] ?? (crit.category_mode.type === "weight" ? (crit.category_mode.weights[i.category] ?? 1) : 1);
  const pref = Math.min(300, Math.round(m.seniority * m.location * m.company * m.pay * m.start * catW * levelMultiplier(i.candidateYoe, i.facts, i.title) * 100));
  return { score: tierN * 1e8 + dlRank * 1e6 + rec * 1e5 + pref * 100 + Math.round(Math.max(0, Math.min(100, i.fit))), tier, share };
}
