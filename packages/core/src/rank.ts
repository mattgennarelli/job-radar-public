import type { CriteriaConfig } from "./criteria.js";
import type { PostingFacts } from "./facts.js";
import { geoMatches, annualPay, payCurrency } from "./filters.js";

type Rank = CriteriaConfig["rank"];
export type ReqStatus = "met" | "partial" | "not_met" | "unclear";

export interface Multipliers { seniority: number; location: number; pay: number; start: number; company: number; missing: number; total: number }

type Req = { type: "required" | "preferred"; status: ReqStatus; kind?: string }
/** Share of required (non-soft) items met: ✅ = 1, 🟡 = 0.5, everything else 0. null when the posting lists none. */
export function requiredShare(reqs: Req[]): number | null {
  const r = reqs.filter((q) => q.type === "required" && q.kind !== "soft");
  return r.length ? r.reduce((a, q) => a + (q.status === "met" ? 1 : q.status === "partial" ? 0.5 : 0), 0) / r.length : null;
}

const NON_US_REGION = /\b(emea|europe|european|eu|nordics?|scandinavia|uk|united kingdom|britain|england|ireland|germany|france|spain|italy|netherlands|portugal|poland|sweden|norway|denmark|finland|switzerland|apac|asia|india|singapore|japan|australia|latam|latin america|brazil|mexico|canada|israel|middle east|africa|dach|benelux)\b/i;
const US_HINT = /\b(us|usa|u\.s\.|united states|north america|americas)\b/i;
/**
 * A remote job that is only open in a non-US country or region (UK, EMEA, Nordics...) counts as non-US for location weights:
 * every listed location is outside the US, or (remote scoped to a country/region) the posting's own location / title names a non-US place and no US one.
 */
export function isNonUsRemote(facts: PostingFacts, hint = ""): boolean {
  if (facts.workplace !== "remote") return false;
  const usLoc = (l: { country: string | null; state: string | null }) => (l.country ? /^(us|usa|united states( of america)?)$/i.test(l.country.trim()) : !!l.state);
  if (facts.locations.length && facts.locations.every((l) => !!l.country && !usLoc(l))) return true;
  if (facts.remote_scope === "anywhere" || facts.remote_scope === "tied_to_location" && facts.locations.some(usLoc)) return false;
  if (facts.locations.some(usLoc)) return false;
  return NON_US_REGION.test(hint) && !US_HINT.test(hint);
}

/** A posting a US-based user shouldn't count as local: every listed place is outside the US, or no US place and the location/title text names a non-US country/region (incl. UK/EMEA-scoped remote). */
const NON_US_CITY = /\b(london|manchester|edinburgh|newcastle|leeds|glasgow|cardiff|belfast|sheffield|liverpool|dublin|paris|berlin|munich|hamburg|frankfurt|amsterdam|rotterdam|brussels|madrid|barcelona|lisbon|milan|rome|zurich|geneva|vienna|stockholm|copenhagen|oslo|helsinki|warsaw|prague|budapest|bucharest|athens|istanbul|bengaluru|bangalore|mumbai|delhi|gurgaon|gurugram|noida|hyderabad|pune|chennai|kolkata|singapore|tokyo|osaka|seoul|shanghai|beijing|shenzhen|hong kong|taipei|bangkok|jakarta|manila|kuala lumpur|sydney|melbourne|auckland|toronto|vancouver|montreal|ottawa|calgary|tel aviv|jerusalem|dubai|abu dhabi|riyadh|cairo|lagos|nairobi|johannesburg|cape town|sao paulo|são paulo|buenos aires|santiago|bogota|mexico city|guadalajara|lima)\b/i;
export function isNonUsPosting(facts: PostingFacts, hint = ""): boolean {
  const places = facts.locations.map((l) => [l.city, l.state, l.country].filter(Boolean).join(" ")).join(" ");
  hint = `${hint} ${places}`;
  if (isNonUsRemote(facts, hint)) return true;
  const usLoc = (l: { country: string | null; state: string | null }) => (l.country ? /^(us|usa|united states( of america)?)$/i.test(l.country.trim()) : !!l.state);
  const locs = facts.locations.filter((l) => l.city || l.state || l.country);
  // non-US only when EVERY listed place is positively abroad (a country that isn't the US, or a known non-US city with no country given); "Palo Alto; Bengaluru" is not
  if (locs.length) return locs.every((l) => (l.country ? !usLoc(l) : !l.state && NON_US_CITY.test(l.city ?? "")));
  return NON_US_REGION.test(hint) && !US_HINT.test(hint);
}

export function locationWeight(rank: Rank, facts: PostingFacts, hint = ""): number {
  const nonUsRemote = isNonUsRemote(facts, hint);
  const dflt = rank.default_location_weight ?? 1;
  const ws = rank.location_weights ?? [];
  let best: number | null = null;
  for (const w of ws) {
    const { remote, country_not, ...geo } = w.match;
    const nc = (c: string) => (/^(us|usa|united states( of america)?)$/i.test(c.trim()) ? "us" : c.trim().toLowerCase());
    const hit = country_not ? (nc(country_not) === "us" && isNonUsPosting(facts, hint)) || (facts.locations.length > 0 && facts.locations.every((l) => !!l.country && nc(l.country) !== nc(country_not)) && facts.workplace !== "remote")
      : remote ? facts.workplace === "remote" && !nonUsRemote : facts.locations.some((l) => geoMatches(l, geo));
    if (hit) best = Math.max(best ?? 0, w.weight);
  }
  return best ?? dflt;
}

export function payWeight(rank: Rank, facts: PostingFacts): number {
  const t = rank.pay_target;
  if (!t) return 1;
  if (facts.pay_max == null) return rank.pay_weights.not_stated;
  if (payCurrency(facts) !== rank.pay_currency) return 1;               // another/unknown currency: not comparable, no pay effect
  const max = annualPay(facts.pay_max, facts, rank.pay_currency);
  if (max == null) return rank.pay_weights.not_stated;
  const min = facts.pay_min != null ? annualPay(facts.pay_min, facts, rank.pay_currency) ?? max : max;
  return max < t.min ? rank.pay_weights.below_target : min <= t.max ? rank.pay_weights.in_target : rank.pay_weights.in_target;
}

export function startWeight(rank: Rank, facts: PostingFacts): number {
  const e = facts.start_date?.earliest;
  if (!e) return 1;                                   // unknown start = no penalty
  const w = rank.start_windows.find((x) => e >= x.from && e <= x.to);
  return w?.weight ?? 1;
}

export function companyBoost(rank: Rank, company: string): number {
  let best = 1;
  for (const [k, v] of Object.entries(rank.company_boost ?? {})) if (company.toLowerCase().includes(k.toLowerCase())) best = Math.max(best, v);
  return best;
}

export function missingMultiplier(rank: Rank, reqs: { type: "required" | "preferred"; status: ReqStatus; kind?: string }[]): number {
  const missing = reqs.filter((r) => r.type === "required" && r.kind !== "soft" && r.status === "not_met").length;
  return Math.max(rank.missing_required_floor, Math.pow(rank.missing_required_penalty, missing));
}

export function multipliers(rank: Rank, p: { company: string; facts: PostingFacts; reqs: Req[]; /** posting location text + title, for non-US remote detection */ locationHint?: string }): Multipliers {
  const seniority = rank.seniority_weights[p.facts.seniority] ?? 1;
  const location = locationWeight(rank, p.facts, p.locationHint);
  const pay = payWeight(rank, p.facts);
  const start = startWeight(rank, p.facts);
  const company = companyBoost(rank, p.company);
  const missing = missingMultiplier(rank, p.reqs);
  return { seniority, location, pay, start, company, missing, total: seniority * location * pay * start * company * missing };
}

/** Final score = model fit (0-100) x code multipliers. Code, not the model, owns the arithmetic. */
export const finalScore = (fit: number, m: Multipliers) => Math.round(fit * m.total * 10) / 10;
