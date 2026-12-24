/** Which delivered matches a user sees. One rule for the Google Sheet and the dashboard, so the two lists are the same set. */
import { enabledCategories, type CriteriaConfig } from "./criteria.js";
import { presentRow } from "./digestItem.js";
import { applyHardFilters } from "./filters.js";
import type { PostingFacts } from "./facts.js";
import { requiredShare } from "./rank.js";
import { rankScore } from "./ranking.js";
import type { CategoryFit, CheckedReq, LevelFit } from "./verify.js";

export interface VisibleInput {
  url: string; company: string; title: string; status: string; notes: string | null; location?: string | null; link_url?: string | null; shown_location?: string | null;
  posted?: string | null; last_seen: Date; score: number; shownLoc?: string;
  /** verified before the user's latest profile / category edit: stays listed until the new verification replaces it */
  recheck?: boolean;
  facts: PostingFacts; vr: { category: string; category_fit?: CategoryFit; level_fit?: LevelFit; fit?: number; requirements: CheckedReq[] };
}

/** True when a stored verification predates the user's latest profile / category edit (`priorSigs` are recorded at that edit). */
export const isRecheck = (verifySig: string | null | undefined, currentSig: string, priorSigs: readonly string[] | null | undefined): boolean =>
  !!verifySig && verifySig !== currentSig && !!priorSigs?.includes(verifySig);

/** Returns the visible rows, with the same link / company / location the email used and today's sort score written onto them. */
export function filterVisible<M extends VisibleInput>(all: M[], o: { crit: CriteriaConfig | null; candYoe: number | null; now: Date; resumeText?: string }): M[] {
  const { crit } = o;
  const current = crit ? new Set(enabledCategories(crit).map((c) => c.name)) : null;
  return all.filter((m) => {
    const acted = m.status !== "new" || !!m.notes;
    if (current && !current.has(m.vr.category) && !acted && !m.recheck) return false;       // category no longer in the user's criteria
    if (crit) {         // same link / location / company name the email used (one render source)
      const pr = presentRow({ url: m.url, location: m.location ?? null, company: m.company, facts: m.facts }, crit, { link_url: m.link_url, shown_location: m.shown_location });
      if (pr) { m.url = pr.url; m.shownLoc = pr.shown; m.company = pr.company; }
      else if (!acted) return false;           // local-only user, no posting in their place
    }
    const rk = crit ? rankScore(crit, { fit: m.vr.fit ?? 0, category_fit: m.vr.category_fit, level_fit: m.vr.level_fit, company: m.company, category: m.vr.category, facts: m.facts, reqs: m.vr.requirements, posted: m.posted ?? null, anchor: m.last_seen, now: o.now, title: m.title, candidateYoe: o.candYoe, location: m.location }) : null;
    if (rk) m.score = rk.score;                                    // every row sorts by today's score, shown or already actioned
    if (acted || !crit || !rk) return true;
    if (!applyHardFilters(crit.hard, { title: m.title, company: m.company, facts: m.facts }, { candidateYoe: o.candYoe, now: o.now, resumeText: o.resumeText }).pass) return false;
    if (m.recheck) return true;                                   // the old grade is about the old profile / categories: don't cut on it
    const share = requiredShare(m.vr.requirements), floor = crit.rank.scoring ? 0 : crit.output.min_required_match;
    return !(floor > 0 && share != null && share < floor) && (crit.rank.scoring ? rk.eligible !== false : (crit.rank.tiering ? (m.vr.fit ?? 0) : rk.score) >= (crit.output.min_score ?? 0));
  });
}
