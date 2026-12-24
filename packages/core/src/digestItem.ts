import type { CriteriaConfig } from "./criteria.js";
import { geoMatches, hasPay, payCurrency, requiredYoe, type Geo } from "./filters.js";
import type { Location, PostingFacts } from "./facts.js";
import { collapseTitle, matchKey } from "./text.js";
import type { CheckedReq } from "./verify.js";

/** First sentence only (the email shows exactly one). */
export function firstSentence(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  const m = t.match(/^(.+?[.!?])(\s|$)/);
  return (m ? m[1]! : t).trim();
}

/** "Chicago" · "Chicago + 13 other offices" · "Remote" · "location not listed". Prefers a city matching the user's own locations. */
function officeParts(locations: Location[], preferred: Geo[], workplace: PostingFacts["workplace"]): { name: string; others: number } | null {
  const places = locations.filter((l) => l.city || l.state || l.country);
  const withCity = places.filter((l) => l.city);
  // country-only entries ("TW", "Canada (Remote)") are not offices: name cities when there are any
  const named = withCity.length ? withCity : places;
  const seen = new Set<string>();
  const uniq = named.filter((l) => { const k = `${l.city ?? ""}|${l.state ?? ""}|${l.country ?? ""}`.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  if (!uniq.length || (!withCity.length && workplace === "remote")) return null;
  const best = uniq.find((l) => preferred.some((g) => geoMatches(l, g))) ?? uniq[0]!;
  return { name: best.city ?? best.state ?? best.country ?? "", others: uniq.length - 1 };
}

export function officeText(locations: Location[], preferred: Geo[], workplace: PostingFacts["workplace"] = "unknown"): string {
  const p = officeParts(locations, preferred, workplace);
  if (!p || !p.name) return workplace === "remote" ? "Remote" : "location not listed";
  return p.others > 0 ? `${p.name} + ${p.others} other office${p.others > 1 ? "s" : ""}` : p.name;
}

const CITY_ABBR: Record<string, string> = { "new york": "NYC", "new york city": "NYC", "san francisco": "SF", "los angeles": "LA", "washington": "DC", "washington dc": "DC" };
/** Compact for tables: "NYC +6", "Chicago", "Remote". */
export function officeShort(locations: Location[], preferred: Geo[], workplace: PostingFacts["workplace"] = "unknown"): string {
  const p = officeParts(locations, preferred, workplace);
  if (!p || !p.name) return workplace === "remote" ? "Remote" : "";
  const name = CITY_ABBR[p.name.toLowerCase()] ?? (p.name.length > 14 ? `${p.name.slice(0, 13)}…` : p.name);
  return p.others > 0 ? `${name} +${p.others}` : name;
}

/** Missing list for a table cell: short labels, capped at ~max characters at a word boundary. */
export function missingShort(missing: string[], max = 60): string {
  const s = missing.join(", ");
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(","), cut.lastIndexOf(" ")) > 20 ? Math.max(cut.lastIndexOf(","), cut.lastIndexOf(" ")) : cut.length).trimEnd()}…`;
}

/** Among near-identical postings, the one to link: one located in the user's preferred places first, then best score. */
const countryKey = (c: string | null | undefined) => (c ?? "").trim().toLowerCase().replace(/^(united states( of america)?|usa)$/, "us").replace(/^(united kingdom|great britain|gb)$/, "uk");
export const sameCountry = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && countryKey(a) === countryKey(b);
export function pickRepresentative<T extends { score: number; facts: { locations: Location[] } }>(members: T[], preferred: Geo[], homeCountry: string | null = null): T {
  const near = (m: T) => m.facts.locations.some((l) => preferred.some((g) => geoMatches(l, g)));
  const home = (m: T) => !!homeCountry && m.facts.locations.some((l) => sameCountry(l.country, homeCountry));
  const pool0 = members.some(near) ? members.filter(near) : members.some(home) ? members.filter(home) : members;
  const direct = pool0.filter((m) => !(m as { via_aggregator?: boolean }).via_aggregator);      // the employer's own posting beats an aggregator copy of the same job
  const pool = direct.length ? direct : pool0;
  return [...pool].sort((a, b) => b.score - a.score)[0]!;
}

const SYMBOL: Record<string, string> = { USD: "$", GBP: "£", EUR: "€" };
/** Pay with its currency: "$165K–$330K", "£150K–£315K", "CAD 90K–120K", "KRW 230M" (no symbol when the currency is unknown). */
export function payShort(f: PostingFacts): string {
  if (!hasPay(f)) return "pay not listed";
  const cur = payCurrency(f);
  const sym0 = cur ? (SYMBOL[cur] ?? `${cur} `) : "";
  const num = (x: number, withSym = true) => {
    const sym = withSym ? sym0 : "";
    if (f.pay_period === "hour") return `${sym}${Math.round(x * 100) / 100}`;
    if (x >= 1_000_000) return `${sym}${(Math.round(x / 100_000) / 10).toString().replace(/\.0$/, "")}M`;
    return x >= 1000 ? `${sym}${Math.round(x / 1000)}K` : `${sym}${x}`;
  };
  const lo = f.pay_min == null ? null : num(f.pay_min), hi = f.pay_max == null ? null : num(f.pay_max, !sym0.endsWith(" ") || lo == null);
  const body = lo === hi || lo == null ? hi! : hi == null ? `${lo}+` : `${lo}–${hi}`;
  return `${body}${f.pay_period === "hour" ? "/hr" : ""}`;
}

const FILLER = /^(strong|excellent|proven|demonstrated|solid|good|advanced|intermediate|relevant|prior|previous|working|hands-on|ability to|experience (with|in|using|of)|familiarity with|proficiency (in|with)|knowledge of|understanding of|at least|minimum of|a minimum of)\s+/i;

/** Fallback short label for requirements stored before the model produced one. */
export function shortenRequirement(text: string): string {
  const WORDS: Record<string, string> = { one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10" };
  const num = text.replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten)\b/gi, (w) => WORDS[w.toLowerCase()]!).replace(/(\d+)\s*\(\d+\)/g, "$1");
  const yrs = num.match(/(\d+)\s*\+?\s*(?:-|–|to)?\s*\d*\s*\+?\s*(?:years?|yrs?)/i);
  if (yrs) return `${yrs[1]}+ yrs experience`;
  let t = text.replace(/\([^)]*\)/g, "").replace(/\s+/g, " ").trim();
  t = t.split(/[,;:]|\bsuch as\b|\bideally\b|\bpreferably\b|\bincluding\b|\bor equivalent\b/i)[0]!.trim();
  for (let i = 0; i < 3 && FILLER.test(t); i++) t = t.replace(FILLER, "");
  const words = t.split(" ").slice(0, 5).join(" ").replace(/[.\s]+$/, "");
  return words || text.slice(0, 30);
}
export const labelOf = (r: CheckedReq) => (r.short && r.short.split(/\s+/).length <= 5 && r.short.length <= 40 ? r.short : shortenRequirement(r.text));

export interface RequirementSummary { total: number; met: number; partial: number; missing: string[] }

const LEVEL_NAME: Partial<Record<PostingFacts["seniority"], string>> = { senior_ic: "senior", staff_principal_ic: "staff+", manager: "manager", vp: "VP", director: "director", md_partner: "partner" };
/** "Needs 3+ yrs (you: ~1)" when the posting's minimum (stated, else implied by its level) clearly exceeds the candidate's own years; null otherwise. */
export function experienceNeed(facts: Pick<PostingFacts, "yoe_min"> & { seniority?: PostingFacts["seniority"] }, candidateYoe: number | null | undefined): string | null {
  const need = requiredYoe({ yoe_min: facts.yoe_min, seniority: facts.seniority ?? "unknown" });
  if (!need || candidateYoe == null || need.yoe - candidateYoe <= 0.5) return null;
  const you = Math.max(0, Math.round(candidateYoe));
  return need.implied ? `Needs ~${need.yoe}+ yrs (${LEVEL_NAME[facts.seniority!] ?? "this level"}; you: ~${you})` : `Needs ${need.yoe}+ yrs (you: ~${you})`;
}

/** "meets X of Y required": ✅ only; required 🟡 are listed as "(partly)", required ❌ by name. Soft skills and unclear items are not shown.
 *  With facts + candidate years, an experience gap leads the list as "Needs 3+ yrs (you: ~1)" and replaces the generic years items. */
export function summarizeRequirements(reqs: CheckedReq[], maxMissing = 4, who?: { facts: Pick<PostingFacts, "yoe_min"> & { seniority?: PostingFacts["seniority"] }; candidateYoe: number | null | undefined }): RequirementSummary {
  const required = reqs.filter((r) => r.type === "required" && r.kind !== "soft");
  const need = who ? experienceNeed(who.facts, who.candidateYoe) : null;
  const shown = need ? required.filter((r) => r.kind !== "yoe") : required;
  const notMet = shown.filter((r) => r.status === "not_met").map(labelOf);
  const partly = shown.filter((r) => r.status === "partial").map((r) => `${labelOf(r)} (partly)`);
  const all = [...(need ? [need] : []), ...notMet, ...partly];
  const missing = all.length > maxMissing ? [...all.slice(0, maxMissing), `+${all.length - maxMissing} more`] : all;
  return { total: required.length, met: required.filter((r) => r.status === "met").length, partial: required.filter((r) => r.status === "partial").length, missing };
}

/** A talent-pool / open-application posting rather than a real role ("Opportunities in Direct Lending", "General Application", "Join our talent network"). */
export const GENERAL_APPLICATION = /^\s*(general application|open application|talent (pool|network|community)|join (our|the) talent|future opportunities|opportunities (in|at|with|for)\b|expression of interest)|\b(talent (pool|network|community)|general application)\s*$/i;
export const isGeneralApplication = (title: string) => GENERAL_APPLICATION.test(title);

/** "3 of 8 requirements met" (+ "(+2 partly)"): the required items met. The tier letter is internal and never shown. */
export function matchLabel(s: Pick<RequirementSummary, "total" | "met" | "partial">, _tier?: string | null): string {
  return `${s.met} of ${s.total} requirements met${s.partial ? ` (+${s.partial} partly)` : ""}`;
}

// ---- similar-role grouping (same company: near-identical title, OR same category and a very similar summary) ----
const SUMMARY_STOP = new Set("a an the and or of to in on at for with by from as is are be into their our your its this that these those it per who which while across both using use via also any all each more most such than then them they will can role team company companies customers customer enterprise engineers engineer build building builds deliver delivery work working works".split(" "));
const stem = (w: string) => w.replace(/(ing|ed|es|s)$/i, "");
const summaryTokens = (t: string) => new Set(t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w.length > 2 && !SUMMARY_STOP.has(w)).map(stem));
/** Dice coefficient over stemmed content words of two one-sentence summaries (0..1). */
export function summarySimilarity(a: string, b: string): number {
  const A = summaryTokens(a), B = summaryTokens(b);
  if (!A.size || !B.size) return 0;
  let i = 0; for (const x of A) if (B.has(x)) i++;
  return (2 * i) / (A.size + B.size);
}
const STOP = new Set(["and", "of", "the", "a", "an", "for", "to", "in", "at", "-", "&"]);
const tokens = (t: string) => new Set(t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w && !STOP.has(w)));
const jaccard = (a: Set<string>, b: Set<string>) => { let i = 0; for (const x of a) if (b.has(x)) i++; return i / (a.size + b.size - i || 1); };

/** Title with location markers and every parenthetical removed ("TAS (Health Care)" and "TAS" share a key stem). */
export function similarityStem(title: string, places: ReadonlySet<string>): string {
  return collapseTitle(title, places).replace(/\s*[([][^)\]]*[)\]]/g, "").replace(/\s+/g, " ").trim();
}

/** Group postings of the same company whose titles are identical after normalization or >= 0.8 token overlap. */
const QUALIFIERS = "korea|korean|japan|japanese|china|chinese|taiwan|india|singapore|australia|canada|uk|united kingdom|england|ireland|france|french|germany|german|spain|spanish|italy|italian|portugal|portuguese|brazil|mexico|netherlands|dutch|sweden|swedish|denmark|norway|finland|poland|polish|turkey|israel|uae|dubai|saudi|egypt|nigeria|kenya|south africa|argentina|chile|colombia|vietnam|thailand|indonesia|philippines|malaysia|hong kong|new zealand|switzerland|austria|belgium|czech|hungary|greece|romania|ukraine|russia|apac|emea|latam|dach|nordics|benelux|anz|japac|international|global|us|usa|united states|america|americas|north america".split("|");
/** Country / language / region words that qualify a title: "(Korea)", "- Japanese", "- UK". Titles differing in these are different roles, never merged. */
export function titleQualifier(title: string): string {
  const parts = [...title.matchAll(/[([]([^)\]]*)[)\]]/g)].map((m) => m[1]!).concat(title.split(/\s+[-–—|]\s+/).slice(1));
  const found = new Set<string>();
  for (const part of parts) for (const q of QUALIFIERS) if (new RegExp(`(^|[^a-z])${q}([^a-z]|$)`, "i").test(part)) found.add(q === "usa" || q === "united states" ? "us" : q);
  found.delete("us"); found.delete("america"); found.delete("americas"); found.delete("north america");          // home-market tags don't split a role
  return [...found].sort().join(",");
}

/** Same company and the SAME normalized title (location markers removed; level words like New Grad / Junior / Senior and every other qualifier stay): office variants of one role merge, different roles never do. */
export function groupSimilar<T extends { company: string; title: string; category?: string; summary?: string }>(items: T[], places: ReadonlySet<string>, _opts: { threshold?: number; summaryThreshold?: number } = {}): T[][] {
  const norm = (t: string) => collapseTitle(t, places).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const keys = items.map((it) => `${matchKey(it.company, "").split("|")[0]!}|${norm(it.title)}|${titleQualifier(it.title)}`);
  const parent = items.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  for (let i = 0; i < items.length; i++)
    for (let j = i + 1; j < items.length; j++)
      if (keys[i] === keys[j]) parent[find(j)] = find(i);
  const groups = new Map<number, T[]>();
  items.forEach((it, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), it]));
  return [...groups.values()];
}

/** Cities to name first in "Chicago + 13 other offices": the user's own locations, then their weighted (preferred) places by weight. */
export function preferredGeos(c: Pick<CriteriaConfig, "hard" | "rank">): Geo[] {
  const weighted = (c.rank.location_weights ?? []).filter((w) => !w.match.remote && (w.match.city || w.match.state)).sort((a, b) => b.weight - a.weight).map((w) => ({ city: w.match.city, state: w.match.state, country: w.match.country }));
  return [...c.hard.locations, ...weighted];
}

/** Company as a person says it: source qualifiers in trailing parentheses ("Contoso (US experienced)", "Fabrikam (incl. Fabrikam Labs)") are dropped. */
export function displayCompany(company: string): string {
  const c = company.replace(/\s*\([^)]*\)\s*$/, "").replace(/^[A-Z]{1,4}[-_]?\d{3,}\s+/, "").replace(/,?\s+(?:LLC|L\.L\.C\.|Inc\.?|Ltd\.?|LP|L\.P\.)$/i, "").trim();       // leading internal requisition/entity codes ("LE0008 Cohen & Co") and legal suffixes go
  return c || company;
}

/** "posted Oct 7 (33d ago)" / "" when unknown. */
export function postedText(info: { date: Date | null; ageDays: number | null; label: string }): string {
  if (info.ageDays == null) return "";
  const when = info.ageDays === 0 ? "today" : info.ageDays === 1 ? "yesterday" : info.label.endsWith("+ days") ? `${info.label} ago` : `${info.ageDays}d ago`;
  return `posted ${when}`;
}
/** "apply by Nov 20" / "". */
export function deadlineText(deadline: string | null | undefined): string {
  if (!deadline) return "";
  const d = new Date(`${deadline}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? "" : `apply by ${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getUTCMonth()]} ${d.getUTCDate()}`;
}

const eqi = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
interface Seg { city: string; state: string | null; workdayCode: string | null }
function parseSeg(seg: string): Seg | null {
  const s = seg.trim();
  if (!s) return null;
  const wd = s.match(/^([A-Z]{2})-(.+)$/);                                   // Workday style: "IL-Chicago"
  if (wd) return { city: wd[2]!.trim(), state: wd[1]!, workdayCode: s };
  const parts = s.split(",").map((x) => x.trim());
  return { city: parts[0]!, state: parts[1] && /^[A-Za-z]{2}$/.test(parts[1]) && !/^us$/i.test(parts[1]) ? parts[1].toUpperCase() : null, workdayCode: null };
}
const segText = (g: Seg) => (g.state ? `${g.city}, ${g.state}` : g.city);

/**
 * The location a user is actually sent to: among the posting's own listed locations (postings.location), the one in the user's
 * preferred/required places; the link is that location's (a Workday req is one page for every office, so its location slug is swapped).
 * Returns null when the user only wants local jobs and none of the listed locations is local (the job fails their location filter).
 */
export function linkLocation(r: { url: string; location: string | null; facts: { locations: Location[]; workplace: string } }, preferred: Geo[], localOnly: boolean): { url: string; shown: string } | null {
  const segs = (r.location ?? "").split(/;|\|/).map(parseSeg).filter((x): x is Seg => !!x);
  // by the user's order of places, not the posting's: a Chicago-first user sees the Chicago office of a "New York; Chicago" role
  let hit = preferred.map((p) => segs.find((g) => (p.city ? eqi(p.city, g.city) : true) && (p.state && g.state ? eqi(p.state, g.state) : true) && (p.city || p.state))).find(Boolean);
  if (!hit) {
    // aggregator wording ("West Loop, Chicago"): a preferred city the extracted facts confirm AND the location text names
    const p = preferred.find((x) => x.city && r.facts.locations.some((l) => eqi(l.city, x.city)) && segs.some((g) => (r.location ?? "").toLowerCase().includes(x.city!.toLowerCase()) && g));
    if (p) hit = { city: p.city!, state: p.state ?? null, workdayCode: null };
  }
  if (hit) {
    let url = r.url;
    // a Workday req is one page for every office (the location in the path is cosmetic): point the link at the user's office
    const slug = url.match(/^https:\/\/[^/]*myworkday(?:jobs|site)\.com\/.*?\/job\/([^/]+)\//)?.[1];
    if (slug && !slug.toLowerCase().includes(hit.city.toLowerCase().replace(/\s+/g, "-"))) {
      const want = hit.workdayCode ?? `${hit.city}${hit.state ? `-${hit.state}` : ""}`;
      url = url.replace(`/job/${slug}/`, `/job/${want.replace(/\s+/g, "-")}/`);
    }
    return { url, shown: segText(hit) };
  }
  if (r.facts.workplace === "remote") return { url: r.url, shown: "Remote" };
  // a multi-office req (EY/Baker Tilly/Cohen: the feed names one office, the posting lists the rest): the extracted facts list the user's place, so the req itself is the apply link
  const fl = r.facts.locations.find((l) => l.city && preferred.some((g) => g.city && geoMatches(l, g)));
  if (fl && segs.length) {
    const mine = segText({ city: fl.city!, state: fl.state && /^[A-Za-z]{2}$/.test(fl.state) ? fl.state.toUpperCase() : null, workdayCode: null });
    return { url: r.url, shown: `${mine} (posted under ${segs[0]!.city})` };       // the city comes from the extracted facts; the link's posting names another office
  }
  if (localOnly && segs.length) return null;
  if (!segs.length) {
    const p = preferred.find((g) => r.facts.locations.some((l) => geoMatches(l, g)));
    if (localOnly && !p && r.facts.locations.length) return null;
    return { url: r.url, shown: officeText(r.facts.locations, preferred, r.facts.workplace as PostingFacts["workplace"]) };
  }
  return { url: r.url, shown: segText(segs[0]!) };
}

/**
 * ONE source for how a match is presented (email AND tracker): the apply link, the location of that link, and the company's display name.
 * `stored` = what the digest actually sent (link verified live); without it a rewritten (unverified) Workday link is never used.
 * Null = the posting fails the user's location requirement (local-only user, no posting in their place).
 */
export function presentRow(r: { url: string; location: string | null; company: string; facts: { locations: Location[]; workplace: string } }, crit: Pick<CriteriaConfig, "hard" | "rank">, stored?: { link_url?: string | null; shown_location?: string | null }): { url: string; shown: string; company: string } | null {
  const company = displayCompany(r.company);
  if (stored?.link_url && stored.shown_location) return { url: stored.link_url, shown: stored.shown_location, company };
  const l = linkLocation(r, preferredGeos(crit), crit.hard.location_mode === "local_only");
  if (!l) return null;
  if (l.url !== r.url) return { url: r.url, shown: linkLocation(r, [], false)?.shown ?? l.shown, company };
  return { ...l, company };
}
