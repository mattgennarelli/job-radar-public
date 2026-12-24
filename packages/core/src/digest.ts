import type { CriteriaConfig } from "./criteria.js";
import { categoryQuotas } from "./select.js";
import { geoMatches, type Geo } from "./filters.js";
import type { Location } from "./facts.js";

/** A stored, verified match as the digest stage sees it. */
export interface EligibleMatch {
  id: string;
  category: string;
  /** display company; at most `output.max_per_company` entries per company per digest */
  company?: string;
  /** name of the output.location_shares entry this posting counts for */
  place?: string;
  score: number;
  /** model fit; floors min_score when scores are tier composites */
  fit?: number;
  /** score already includes the category weight (tiered ranking) */
  preRanked?: boolean;
  /** non-US posting (see output.max_non_us_per_digest) */
  nonUs?: boolean;
  /** shown in an earlier digest */
  delivered: boolean;
  timesShown: number;
  lastShownAt: Date | null;
}
/** True when the company is one of the group's (whole-word match: "EY" matches "EY-Parthenon", not "Disney"). */
export function inCompanyGroup(company: string, names: string[]): boolean {
  return names.some((n) => new RegExp(`(^|[^\\p{L}\\p{N}])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "iu").test(company));
}
/** Slots per place out of `total` (largest remainder; shares that sum under 1 leave the rest open). */
export function placeQuotas(shares: { name: string; share: number }[], total: number): Map<string, number> {
  const exact = shares.map((s) => ({ name: s.name, q: total * s.share }));
  const out = new Map(exact.map((e) => [e.name, Math.floor(e.q + 1e-9)]));
  let left = Math.min(total, Math.round(exact.reduce((a, e) => a + e.q, 0))) - [...out.values()].reduce((a, b) => a + b, 0);
  for (const e of [...exact].sort((a, b) => (b.q - Math.floor(b.q + 1e-9)) - (a.q - Math.floor(a.q + 1e-9)))) { if (left <= 0) break; out.set(e.name, out.get(e.name)! + 1); left--; }
  return out;
}

/** The office line shows the city the posting was counted under for location shares: "Chicago, IL (also New York)". `shown` = the apply link's own location. */
export function countedOffice(shown: string, locations: Location[], shares: { name: string; locations: Geo[] }[], place: string | undefined): string {
  const mine = shares.find((s) => s.name === place);
  if (!mine) return shown;
  const names = (s: { locations: Geo[] }) => s.locations.some((g) => g.city && shown.toLowerCase().includes(g.city.toLowerCase()));
  const also = shares.filter((s) => s !== mine && locations.some((l) => s.locations.some((g) => geoMatches(l, g)))).map((s) => s.name);
  const g = mine.locations[0]!;
  const head = names(mine) ? shown : [g.city, g.state].filter(Boolean).join(", ");
  const extra = also.filter((n) => !head.toLowerCase().includes(n.toLowerCase()));
  return extra.length ? `${head} (also ${extra.join(", ")})` : head;
}
export type DigestLabel = "new" | "still_open";
export interface DigestSelection { items: { id: string; label: DigestLabel }[]; newCount: number; stillOpenCount: number; firstDigest: boolean; skip: boolean }

/**
 * Which matches go in today's digest. Caller passes only matches that are verified, in-category, open, and not actioned
 * (status 'new'). Rules (per-user config only):
 *  - first digest (nothing ever delivered): top `daily_max` currently open matches (the backfill), category mix applied;
 *  - otherwise: today's NEW matches (not yet delivered) by the same mix, at most daily_max;
 *  - "Still open": up to min(output.still_open_max, daily_max - new) previously delivered matches (never more than daily_max items in total), least recently shown first, under the new ones;
 *  - nothing new: the digest still goes out as "No new matches today" (+ the still-open list, if any).
 */
export function selectDigest(all: EligibleMatch[], crit: Pick<CriteriaConfig, "category_mode" | "output">, opts: { stillOpenMaxShows?: number | null; /** stage-1 ranking: eligibility already gated every match, so no score floor */ noFloor?: boolean } = {}): DigestSelection {
  const { daily_max } = crit.output;
  const min_score = opts.noFloor ? 0 : crit.output.min_score ?? 0;
  const firstDigest = !all.some((m) => m.delivered);
  const eligible = all.filter((m) => (m.fit ?? m.score) >= min_score);
  const perCo = crit.output.max_per_company ?? 2;
  const groupCaps = crit.output.company_group_caps ?? [];
  const coKey = (m: EligibleMatch) => (m.company ?? m.id).toLowerCase();
  const maxNonUs = crit.output.max_non_us_per_digest ?? null;
  const shares = crit.output.location_shares ?? [];
  const places = placeQuotas(shares, daily_max);
  const capped = new Set(shares.filter((s) => s.cap).map((s) => s.name));
  const mode = crit.category_mode;
  const cats = mode.type === "mix" ? categoryQuotas(mode.shares, daily_max) : null;
  // weight mode without a pre-ranked score: the category weight is part of the order
  const preRanked = all.some((m) => m.preRanked);
  const rank = (m: EligibleMatch) => (mode.type === "weight" && !preRanked ? m.score * (mode.weights[m.category] ?? 1) : m.score);

  // Greedy: walk the candidates in order and take each one that fits every cap given what is ALREADY SELECTED; a candidate that is not selected uses no cap.
  const chosen: EligibleMatch[] = [];
  const count = new Map<string, number>();
  const n = (k: string) => count.get(k) ?? 0;
  const groups = (m: EligibleMatch) => groupCaps.filter((g) => inCompanyGroup(m.company ?? "", g.companies));
  /** never relaxed: per company, company group, non-US, and a capped place's share */
  const hardFits = (m: EligibleMatch) =>
    n(`c:${coKey(m)}`) < perCo && groups(m).every((g) => n(`g:${g.name}`) < g.max) && !(m.nonUs && maxNonUs != null && n("nonus") >= maxNonUs)
    && !(m.place != null && capped.has(m.place) && n(`p:${m.place}`) >= places.get(m.place)!);
  const placeFits = (m: EligibleMatch) => !places.size || (m.place != null && n(`p:${m.place}`) < (places.get(m.place) ?? 0));
  const catFits = (m: EligibleMatch) => !cats || n(`k:${m.category}`) < (cats.get(m.category) ?? 0);
  const take = (m: EligibleMatch) => {
    chosen.push(m);
    for (const k of [`c:${coKey(m)}`, ...groups(m).map((g) => `g:${g.name}`), ...(m.nonUs ? ["nonus"] : []), ...(m.place != null ? [`p:${m.place}`] : []), `k:${m.category}`]) count.set(k, n(k) + 1);
  };
  /** location split and category mix are preferences relaxed in turn (the split outranks the mix), so slots don't stay empty while something qualifies */
  const fill = (from: EligibleMatch[], limit: number, quotaMin: number) => {
    const out: EligibleMatch[] = [];
    for (const [byPlace, byCat] of [[true, true], [true, false], [false, true], [false, false]] as const) {
      for (const m of from) {
        if (out.length >= limit) return out;
        if (chosen.includes(m) || !hardFits(m) || (byPlace && !placeFits(m)) || (byCat && (!catFits(m) || m.score < quotaMin))) continue;
        take(m); out.push(m);
      }
    }
    return out;
  };
  const fresh = eligible.filter((m) => !m.delivered).sort((a, b) => rank(b) - rank(a));
  const quotaMin = (opts.noFloor ? 0.5 : 0) * Math.max(0, ...fresh.map((m) => m.score));
  const picked = fill(fresh, daily_max, quotaMin).sort((a, b) => b.score - a.score);
  const items: DigestSelection["items"] = picked.map((p) => ({ id: p.id, label: "new" as const }));
  // "Still open": up to still_open_max previously delivered matches (status New or Interested; the caller never passes Applied / Not interested), least recently shown first.
  // Repeats are never part of "New for you": a match delivered before can only appear here. Same caps, counted together with the new ones.
  const maxShows = opts.stillOpenMaxShows ?? null;
  const pool = eligible
    .filter((m) => m.delivered && (maxShows == null || m.timesShown < maxShows))
    .sort((a, b) => (a.lastShownAt?.getTime() ?? 0) - (b.lastShownAt?.getTime() ?? 0) || b.score - a.score);
  const stillOpenSlots = Math.max(0, Math.min(crit.output.still_open_max ?? 3, daily_max - picked.length));   // daily_max is the TOTAL email size: New fills first, Still open only takes what is left
  const kept = fill(pool, stillOpenSlots, 0);
  for (const m of kept) items.push({ id: m.id, label: "still_open" });
  const stillOpen = kept.length;
  return { items, newCount: picked.length, stillOpenCount: stillOpen, firstDigest, skip: false };   // a no-new day still sends ("No new matches today" + the still-open list)
}

/** Local calendar date (YYYY-MM-DD) and minutes-since-midnight in an IANA timezone. */
export function localClock(now: Date, timezone: string): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const g = (t: string) => parts.find((p) => p.type === t)!.value;
  return { date: `${g("year")}-${g("month")}-${g("day")}`, minutes: Number(g("hour")) * 60 + Number(g("minute")) };
}

/** No digest is ever sent between 21:00 and 06:00 in the user's own time zone (a late or early runner waits for the window). */
export const QUIET_START_MIN = 21 * 60, QUIET_END_MIN = 6 * 60;
export const inQuietHours = (localMinutes: number) => localMinutes >= QUIET_START_MIN || localMinutes < QUIET_END_MIN;

/** Due once the local time passes deliver_at ("HH:MM"), outside quiet hours (21:00-06:00 local), and nothing was recorded for that local date yet. */
export function isDue(now: Date, o: { deliver_at: string; timezone: string }, alreadyDigestDates: ReadonlySet<string>): { due: boolean; localDate: string; quiet: boolean } {
  const { date, minutes } = localClock(now, o.timezone);
  const [h, m] = o.deliver_at.split(":").map(Number);
  const quiet = inQuietHours(minutes);
  return { due: !quiet && minutes >= h! * 60 + m! && !alreadyDigestDates.has(date), localDate: date, quiet };
}
