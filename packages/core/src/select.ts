import type { CriteriaConfig } from "./criteria.js";

/** `fit` (model fit 0-100) is what min_score floors when a user ranks by tiers (score is then a composite sort key). */
export interface Scored { id: string; category: string; score: number; fit?: number }

/** Slots per category out of `total`. Largest remainder: floor each share, hand the leftover slots to the biggest fractions (rounding each share overshoots: 4.5 + 1.5 -> 5 + 2). */
export function categoryQuotas(shares: Record<string, number>, total: number): Map<string, number> {
  const exact = Object.entries(shares).map(([cat, share]) => ({ cat, q: total * share }));
  const quota = new Map(exact.map((e) => [e.cat, Math.floor(e.q + 1e-9)]));
  let left = Math.min(total, Math.round(exact.reduce((a, e) => a + e.q, 0))) - [...quota.values()].reduce((a, b) => a + b, 0);
  for (const e of [...exact].sort((a, b) => (b.q - Math.floor(b.q + 1e-9)) - (a.q - Math.floor(a.q + 1e-9)))) { if (left <= 0) break; quota.set(e.cat, quota.get(e.cat)! + 1); left--; }
  return quota;
}

/** Apply category_mode and daily_max. weight: multiply scores, take top N. mix: quota per category, leftovers to best remaining. */
export function pickDaily<T extends Scored>(items: T[], mode: CriteriaConfig["category_mode"], dailyMax: number, minScore: number, o: { preRanked?: boolean; /** a category's reserved slot is filled only by an item scoring at least this share of the day's top score; a slot nobody qualifies for goes to the best remaining item */ quotaFloor?: number } = {}): T[] {
  const eligible = items.filter((x) => (x.fit ?? x.score) >= minScore);
  if (mode.type === "weight" && !o.preRanked) {
    const adj = (x: T) => x.score * (mode.weights[x.category] ?? 1);
    return [...eligible].sort((a, b) => adj(b) - adj(a)).slice(0, dailyMax);
  }
  const byScore = (a: T, b: T) => b.score - a.score;
  if (mode.type === "weight") return [...eligible].sort(byScore).slice(0, dailyMax);
  const quotaMin = (o.quotaFloor ?? 0) * Math.max(0, ...eligible.map((x) => x.score));
  const picked: T[] = [];
  const used = new Set<string>();
  const entries = Object.entries(mode.shares);
  const quota = categoryQuotas(mode.shares, dailyMax);
  for (const [cat] of entries) {
    for (const x of eligible.filter((e) => e.category === cat && e.score >= quotaMin).sort(byScore).slice(0, quota.get(cat)!)) { picked.push(x); used.add(x.id); }
  }
  for (const x of eligible.filter((e) => !used.has(e.id)).sort(byScore)) { if (picked.length >= dailyMax) break; picked.push(x); }
  return picked.sort(byScore).slice(0, dailyMax);
}
