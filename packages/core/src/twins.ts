import { postedInfo } from "./ranking.js";

/** A posting as the repost check sees it. A closed-and-reposted job comes back under a new id: it is still the same job. */
export interface TwinPosting { company: string; title: string; location?: string | null }

const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/** "Silna Health", "silnahealth.com" and "Silna Health, Inc." are one company. */
const companyKey = (c: string) => flat(c.replace(/\s*\([^)]*\)\s*$/, "").replace(/,?\s+(?:LLC|Inc\.?|Ltd\.?|LP)$/i, "").trim().replace(/\.(com|ai|io)$/i, ""));
const places = (l: string | null | undefined) => new Set((l ?? "").split(/;|\||\s+and\s+/i).map((x) => flat(x.replace(/\b(new york city|nyc)\b/i, "new york"))).filter(Boolean));

/** Same company + same title + same location (one location list may be a subset of the other: offices come and go on a repost). */
export function sameJob(a: TwinPosting, b: TwinPosting): boolean {
  if (flat(a.title) !== flat(b.title) || companyKey(a.company) !== companyKey(b.company)) return false;
  const x = places(a.location), y = places(b.location);
  if (!x.size || !y.size) return x.size === y.size;
  const [small, big] = x.size <= y.size ? [x, y] : [y, x];
  return [...small].every((p) => big.has(p));
}

/** The earliest stated posting date among a job's postings, as an ISO string; the first posting's own text when none has a date. */
export function originalPosted(all: { posted: string | null; last_seen: Date }[]): string | null {
  const dates = all.map((p) => postedInfo(p.posted, p.last_seen).date).filter((d): d is Date => !!d);
  return dates.length ? new Date(Math.min(...dates.map(Number))).toISOString() : all[0]?.posted ?? null;
}
