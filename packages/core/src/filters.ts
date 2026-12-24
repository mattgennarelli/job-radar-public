import { countryCode } from "./countries.js";
import { containsPhrase } from "./phrases.js";
import type { CriteriaConfig } from "./criteria.js";
import type { Location, PostingFacts } from "./facts.js";

type Hard = CriteriaConfig["hard"];
export type Geo = { city?: string; state?: string; country?: string };

export type CutReason =
  | "location" | "location_excluded" | "workplace" | "employment_type" | "seniority"
  | "pay_below_floor" | "yoe_too_high" | "yoe_gap" | "title_excluded" | "company_blocked" | "deadline_passed" | "language_in_title" | "temp_or_agency" | "ai_training_gig";

/** Universal: temporary / seasonal / fixed-term roles and agency-staffed seats ("(External Agency Staff)", "temp to perm") are never delivered. */
export const TEMP_OR_AGENCY_TITLE = /\b(temp|temporary|temp[- ]to[- ](perm|permanent|hire)|seasonal|fixed[- ]term|contract[- ]to[- ](hire|perm)|(external )?agency (staff|contractor|worker)|via (an? )?agency)\b/i;
/** Universal: postings whose employer is a staffing / recruiting agency (the real employer is undisclosed). */
export const STAFFING_AGENCY = /\b(robert half|randstad|adecco|kforce|teksystems|insight global|aerotek|actalent|aston carter|kelly services|manpower(group)?|experis|^hays$|hays (plc|recruitment|specialist)|michael page|page group|pagegroup|korn ferry|green key|selby jennings|phaidon|glocap|atlantic group|madison[- ]davis|long ridge partners|career group|russell tobin|brooksource|judge group|yoh|beacon hill|jobot|cybercoders|motion recruitment|apex systems|vaco|creative circle|aquent|akkodis|modis|collabera|mondo|express employment|spherion|tandym|addison group|solomon page|harnham|oxford global|lhh|staffing|recruit(ing|ment) (agency|firm|group|partners|solutions))\b/i;
/** Recruiter wording ("our client, a leading fund", "hiring on behalf of our client"). Deliberately not a bare "our client": consulting firms say that about their own clients.
 * Written for Postgres too (`\y` = word boundary), so queries can test full descriptions without loading them. */
export const AGENCY_TEXT_SQL = String.raw`\y(our|my) client(, (a|an|one) | (is|are) (seeking|looking|searching|hiring|a|an)\y| (seeks|has (retained|engaged))\y)|\y(recruiting|hiring|searching|seeking|representing|retained|engaged)\y[^.]{0,40}\yon behalf of (our|my|a) client(?![s'’])`;
export const AGENCY_TEXT = new RegExp(AGENCY_TEXT_SQL.replace(/\\y/g, "\\b"), "i");

export type FilterResult = { pass: true; flags: string[] } | { pass: false; reason: CutReason };

const eq = (a: string | null | undefined, b: string | undefined) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

/** A posting location satisfies a geo spec when every field the spec names matches; fields the posting leaves null don't veto state/country. */
export function geoMatches(loc: Location, g: Geo): boolean {
  if (g.city && !eq(loc.city, g.city)) return false;
  if (g.state && loc.state && !eq(loc.state, g.state)) return false;
  if (g.state && !loc.state && !g.city) return false;
  if (g.country && loc.country && !eq(loc.country, g.country)) return false;
  return !!(g.city || g.state || g.country);
}

const anyMatch = (locs: Location[], gs: Geo[]) => locs.some((l) => gs.some((g) => geoMatches(l, g)));

const US_STATES = new Set("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(" "));
export const isUsLocation = (l: Location) => (l.country ? /^(us|usa|united states( of america)?)$/i.test(l.country.trim()) : !!l.state && US_STATES.has(l.state.trim().toUpperCase()));

const US_STATE_NAMES = /^(alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming|district of columbia)$/i;
const isUsState = (s: string) => US_STATES.has(s.trim().toUpperCase()) || US_STATE_NAMES.test(s.trim());

/** The country a posting's place is in, or null when it names none. A stated US state counts as the US. */
function postingCountry(l: Location): string | null {
  if (l.country) return countryCode(l.country);
  return l.state && isUsState(l.state) ? "US" : null;
}

/** The countries a user's places name (a country written as the place, or given with it), US left out. "Georgia" is the state. */
export function placeCountries(places: Geo[]): Set<string> {
  const out = new Set<string>();
  for (const g of places) {
    const named = [g.country, g.city, g.state].find((x) => x && (x === g.country || (!isUsState(x) && x.trim().length > 2) || /^uk$/i.test(x.trim())));
    const code = countryCode(named);
    if (code && code !== "US") out.add(code);
  }
  return out;
}

/** Every place that names a country is outside the US and outside the countries in the user's places. */
export function onlyElsewhere(locations: Location[], places: Geo[]): boolean {
  const named = locations.map(postingCountry).filter((c): c is string => !!c);
  if (!named.length) return false;
  const home = placeCountries(places).add("US");
  return named.every((c) => !home.has(c));
}

/** Currency of the stated pay: the posting's own code, else USD for a posting located in the US (rows extracted before pay_currency existed), else unknown. */
export function payCurrency(f: Pick<PostingFacts, "pay_currency" | "locations">): string | null {
  if (f.pay_currency) return f.pay_currency;
  return (f.locations ?? []).length > 0 && f.locations.some(isUsLocation) ? "USD" : null;
}
/** Pay is stated at all (either bound). */
export const hasPay = (f: Pick<PostingFacts, "pay_min" | "pay_max">) => f.pay_min != null || f.pay_max != null;
/** Annual figure comparable to a user's number in `currency`; null when not stated or in a different/unknown currency. */
export function annualPay(x: number | null, f: Pick<PostingFacts, "pay_period" | "pay_currency" | "locations">, currency: string): number | null {
  if (x == null || payCurrency(f) !== currency) return null;
  if (f.pay_period === "hour") return x * 2080;
  if (f.pay_period === "year") return x;
  return x >= 10_000 ? x : null;          // unlabeled small numbers are not safely annual: unknown
}

/** Posting facts plus the years figure the SQL side derives from the requirement text for bulk loads (see slimFacts in the worker). */
export type FactsWithYears = PostingFacts & { yoe_text?: number | null };

/**
 * Years the posting itself states in its requirement text ("At least 5 years ... Consultant role", "4+ years of experience"): per requirement
 * the smallest figure it names (a "0-4 years" range asks for 0), across required (non-soft) requirements the largest. Null when none state years.
 */
export function yearsFromRequirements(reqs: { text: string; kind?: string }[] | undefined | null): number | null {
  let best: number | null = null;
  for (const r of reqs ?? []) {
    if (r.kind === "soft") continue;
    const nums = [...r.text.matchAll(/(\d{1,2})\s*\+?\s*(?:(?:to|-|–)\s*\d{1,2}\s*\+?\s*)?years?\b/gi)].map((m) => Number(m[1]));
    if (!nums.length) continue;
    const y = Math.min(...nums);
    best = best == null ? y : Math.max(best, y);
  }
  return best;
}
/** Stated minimum years: the extracted yoe_min or the figure in the requirement text, whichever is higher. */
export function statedYoe(f: Pick<FactsWithYears, "yoe_min"> & Partial<Pick<FactsWithYears, "yoe_text" | "requirements">>): number | null {
  const t = f.yoe_text !== undefined ? f.yoe_text : yearsFromRequirements(f.requirements);
  const ys = [f.yoe_min, t].filter((y): y is number => y != null);
  return ys.length ? Math.max(...ys) : null;
}

const LANGS = "german|french|spanish|portuguese|italian|dutch|mandarin|cantonese|chinese|japanese|korean|arabic|hindi|russian|polish|turkish|swedish|danish|norwegian|finnish|hebrew|thai|vietnamese|greek|czech|hungarian|romanian|ukrainian|indonesian|tagalog|urdu|bengali|farsi|persian";
const LANG_TITLE = new RegExp(`\\b(${LANGS})\\b[\\s-]*(speaking|speaker|fluent|fluency|bilingual|language|native|\\(native\\))|\\b(bilingual|fluent|fluency|native)\\b[^,|()]{0,25}\\b(${LANGS})\\b|\\((?:${LANGS})\\)|\\b(${LANGS})\\s*[-–—/]\\s*(?:speaking|market)\\b`, "i");
/** A language the TITLE asks for ("Account Executive (German speaking)") that the resume never mentions; null when the title names none or the resume covers it. */
export function languageNeededByTitle(title: string, resumeText: string): string | null {
  const m = LANG_TITLE.exec(title);
  if (!m) return null;
  if (/\b(preferred|a plus|desired|nice to have|bonus)\b/i.test(title)) return null;       // "Spanish Speaking Preferred" is not a requirement
  const lang = (title.slice(m.index).match(new RegExp(`\\b(${LANGS})\\b`, "i")) ?? [])[1]?.toLowerCase();
  if (!lang) return null;
  return resumeText.toLowerCase().includes(lang) ? null : lang;
}

/** Hard filters (code, never the model). Unknown facts PASS. */
/** Typical minimum experience for a level, used only when the posting states no years itself. */
const IMPLIED_YOE: Partial<Record<PostingFacts["seniority"], number>> = { senior_ic: 4, staff_principal_ic: 7, manager: 5, vp: 8, director: 8, md_partner: 8 };
const JUNIOR_TITLE = /\b(associate product manager|assistant|apm|intern|junior|jr\.?|entry[- ]level|graduate|new grad)\b/i;
const STAFF_TITLE = /\b(principal|(?<!technical )staff(?! accountant| nurse| writer)|director|vp|vice president|head of)\b/i;
const SENIOR_TITLE = /\b(senior|sr\.?|group|lead(?!\s*(gen|generation|development)))\b/i;
/** A Senior marker in any of the forms boards use: "Senior X", "Sr. X", "(Senior) X", "[Senior] X", "X (Senior)", "Senior/ Lead X", "Senior/Staff X". */
export const SENIOR_MARK = /^\s*(senior|sr\.?)(?=[\s\/,\-–—]|$)|[(\[]\s*(senior|sr\.?)\s*[)\]]|(^|[\s\/])(senior|sr\.?)\s*\/\s*\w/i;
/** The posting's level with the title's Senior marker applied: an `unknown` level reads as senior_ic when the title carries one (unless it also says junior/entry/intern). */
export function effectiveSeniority<S extends string>(seniority: S, title: string | null | undefined): S | "senior_ic" {
  if (seniority !== "unknown" || !title) return seniority;
  return SENIOR_MARK.test(title) && !JUNIOR_TITLE.test(title) ? "senior_ic" : seniority;
}
/** "Manager" as a LEVEL (people manager / consulting-finance grade): Engineering Manager, Manager of X, "Manager, X", "X - Manager", Senior Manager. */
const LEVEL_MANAGER = /(^|[-–—|,(]\s*)manager\b|\bmanager\s*(of\b|[,:–—-])|\b(engineering|software|data science|data|ml|machine learning|design|research|security|infrastructure|analytics|devops|sre|finance|audit|tax|advisory|consulting)\s+manager\b|[-–—|]\s*manager\s*$/i;
/** Role-name managers (Product Manager, Account Manager...) name the job, not the level: senior only with a Senior/Lead/Group/Principal prefix, which SENIOR_TITLE / STAFF_TITLE catch. */
const ROLE_MANAGER = /\b(product|program|project|technical program|technical project|account|customer success|partner|community|marketing|brand|content|growth|operations|sales|business|delivery|implementation|solutions|support|channel|alliances?|vendor|event|talent|recruiting|people|engagement)\s+manager\b/i;
/** Finance / accounting / advisory staff grades that sit below Manager: Senior Associate / Analyst / Accountant, "Senior - Transaction Advisory Services". */
const STAFF_GRADE_TITLE = /\bsenior\s+(associate|analyst|accountant|auditor)\b|^\s*senior\s*[-–—]\s*(transaction|audit|assurance|tax|advisory|valuation|forensic|consulting|financial|deal)/i;
const ABOVE_STAFF_GRADE = /\b(manager|director|principal|vp|vice president|head|lead|managing|partner)\b/i;
/** A user who asked for Senior Associate roles is not held to the years the level / title merely implies for a Senior Associate-grade posting (only stated years count). */
export function seniorAssociateExempt(hard: Pick<Hard, "levels_requested">, seniority: string, title: string): boolean {
  return !!hard.levels_requested?.includes("senior_associate") && (seniority === "senior_associate" || STAFF_GRADE_TITLE.test(title)) && !ABOVE_STAFF_GRADE.test(title);
}
const MANAGER_UP_LEVELS = new Set(["manager", "vp", "director", "md_partner", "staff_principal_ic"]);
const MANAGER_UP_TITLE = /\b(manager|director|vp|vice president|principal|head of|managing partner|general partner)\b/i;
/** A grade below manager named in the title ("Senior Associate or Manager", "Associate/Vice President"): the role is open to it. "Associate Director" is not such a grade. */
const LOWER_GRADE_TITLE = /\b(analyst|associate(?!\s+(director|principal|vice president|vp)\b)|assistant)\b/i;
export function managerOrAbove(seniority: string, title: string): boolean {
  return !LOWER_GRADE_TITLE.test(title) && (MANAGER_UP_LEVELS.has(seniority) || MANAGER_UP_TITLE.test(title));
}
export function titleImpliedYoe(title: string): number | null {
  if (JUNIOR_TITLE.test(title)) return null;
  if (STAFF_TITLE.test(title)) return 7;
  if (SENIOR_TITLE.test(title)) return 4;
  if (ROLE_MANAGER.test(title)) return null;
  if (/\bmanager\b/i.test(title) && LEVEL_MANAGER.test(title)) return 4;
  return null;
}
/** Years the posting needs: its stated minimum, else implied by the extracted level or the title (whichever is higher). `implied` is true for the fallback. */
const ARCH_RESEARCH_TITLE = /\b(architect|research(er)?|research (scientist|engineer|lead|manager))\b/i;
const NOT_SENIOR_RESEARCH = /\b(research (analyst|associate|assistant|intern|coordinator)|analyst|associate|assistant|intern|junior|jr\.?)\b/i;
/** Annual USD figure of the stated pay (top of the range), or null. */
const annualUsd = (f: Pick<PostingFacts, "pay_min" | "pay_max" | "pay_period" | "pay_currency" | "locations">) => annualPay(f.pay_max ?? f.pay_min, f, "USD");
/**
 * Years the posting needs: its stated minimum (extracted or in the requirement text); when it states none, implied by the extracted level or the
 * title (whichever is higher), and a posting with no stated years at all that pays >= $250K or is an Architect / Research title reads as senior (4).
 * `implied` is true for the fallbacks.
 */
export function requiredYoe(f: Pick<FactsWithYears, "yoe_min" | "seniority"> & Partial<Pick<FactsWithYears, "requirements" | "yoe_text">> & Partial<Pick<PostingFacts, "pay_min" | "pay_max" | "pay_period" | "pay_currency" | "locations">>, title?: string): { yoe: number; implied: boolean } | null {
  const stated = statedYoe(f);
  if (stated != null) return { yoe: stated, implied: false };
  const rich = f.locations !== undefined && (annualUsd(f as never) ?? 0) >= 250_000;
  const archResearch = !!title && ARCH_RESEARCH_TITLE.test(title) && !NOT_SENIOR_RESEARCH.test(title);
  const ys = [IMPLIED_YOE[effectiveSeniority(f.seniority, title) as PostingFacts["seniority"]], title ? titleImpliedYoe(title) : null, rich || archResearch ? 4 : null].filter((y): y is number => y != null);
  return ys.length ? { yoe: Math.max(...ys), implied: true } : null;
}

/** Gig work training or rating AI models (annotation, "AI trainer", expert-panel research tasks). Needs BOTH the AI-training work and gig wording, so ML engineering jobs that mention annotation or model evaluation stay. */
export const AI_WORK_SQL = String.raw`\y(AI (trainer|tutor)s?\y|data[- ]annotat(ion|or)|(train|training|improve|improving|evaluate|evaluating) (of )?(frontier |advanced )?(AI|LLM|large language) (models?|systems?|responses|outputs)|AI[- ]powered [a-z ]{0,30}reasoning|AI research projects?\y)`;
export const AI_GIG_SQL = String.raw`(\y(freelance|independent contractor|per hour|hourly rate|task[- ]based)\y|sharing a speciali[sz]ed)`;
const pg2js = (s: string) => new RegExp(s.replace(/\\y/g, "\\b"), "i");
const AI_WORK = pg2js(AI_WORK_SQL), AI_GIG = pg2js(AI_GIG_SQL);
export const aiGigText = (description: string) => AI_WORK.test(description) && AI_GIG.test(description);
const AI_GIG_COMPANY = /\b(24-MAG|DataAnnotation|Outlier|Alignerr)\b/i;
const AI_GIG_TITLE = /\b(AI (trainer|tutor)|data annotator|AI training (expert|specialist|analyst))\b/i;
export function applyHardFilters(hard: Hard, p: { title: string; company: string; facts: PostingFacts; /** the description matched AGENCY_TEXT */ agencyText?: boolean; /** the description reads as AI-training gig work (aiGigText) */ aiGig?: boolean }, opts: { candidateYoe?: number | null; /** clock for the deadline check (default: now) */ now?: Date; /** the user's resume: a language the title demands that it never mentions cuts the posting */ resumeText?: string } = {}): FilterResult {
  const f = p.facts as FactsWithYears;
  const flags: string[] = [];


  if (containsPhrase(p.company, hard.company_block)) return { pass: false, reason: "company_blocked" };
  if (containsPhrase(p.title, hard.title_exclude)) return { pass: false, reason: "title_excluded" };
  if (TEMP_OR_AGENCY_TITLE.test(p.title) || STAFFING_AGENCY.test(p.company) || p.agencyText) return { pass: false, reason: "temp_or_agency" };
  if (!hard.include_ai_training_gigs && (p.aiGig || AI_GIG_COMPANY.test(p.company) || AI_GIG_TITLE.test(p.title))) return { pass: false, reason: "ai_training_gig" };
  if (f.employment_type !== "unknown" && !hard.employment_types.includes(f.employment_type as never)) return { pass: false, reason: "employment_type" };
  if (hard.seniority_excluded.includes(effectiveSeniority(f.seniority, p.title) as PostingFacts["seniority"])) return { pass: false, reason: "seniority" };
  if (hard.cut_manager_and_above && managerOrAbove(f.seniority, p.title)) return { pass: false, reason: "seniority" };
  if (f.workplace !== "unknown" && !hard.workplace_allowed.includes(f.workplace as never)) return { pass: false, reason: "workplace" };

  // location
  const locs = f.locations.filter((l) => l.city || l.state || l.country);
  const remoteUntied = f.workplace === "remote" && f.remote_scope !== "tied_to_location";
  if (hard.location_mode === "local_only") {
    if (remoteUntied) return { pass: false, reason: "location" };              // remote, not tied to the user's city (a feed may still stamp a city on it)
    if (locs.length) { if (!anyMatch(locs, hard.locations)) return { pass: false, reason: "location" }; }
    else flags.push("location_unknown");
  } else if (hard.location_mode === "local_or_remote_anywhere") {
    const local = locs.length > 0 && anyMatch(locs, hard.locations);
    // "remote, one country" counts only when that country is the user's: the US, one in their places, or none named
    const remoteOk = f.workplace === "remote" && (f.remote_scope === "anywhere" || (f.remote_scope === "country" && !onlyElsewhere(locs, hard.locations)));
    if (locs.length && !local && !remoteOk) return { pass: false, reason: "location" };
  } else if (!hard.non_us_ok && !(f.workplace === "remote" && f.remote_scope === "anywhere") && onlyElsewhere(locs, hard.locations)) {
    return { pass: false, reason: "location" };          // "anywhere" means anywhere in the user's own countries
  }
  if (hard.locations_excluded?.length && locs.length && locs.every((l) => hard.locations_excluded!.some((g) => geoMatches(l, g))))
    return { pass: false, reason: "location_excluded" };

  // checked after place / type / level so a cut is credited to the first reason that matters (a German-speaking job in Munich is a location cut, not a language cut)
  // an application deadline already behind us: the posting is dead, whatever its age
  if (f.deadline && new Date(`${f.deadline}T23:59:59Z`).getTime() < (opts.now ?? new Date()).getTime()) return { pass: false, reason: "deadline_passed" };
  if (opts.resumeText != null && languageNeededByTitle(p.title, opts.resumeText)) return { pass: false, reason: "language_in_title" };

  // pay
  if (!hasPay(f)) flags.push("pay_not_stated");
  else if (payCurrency(f) !== hard.pay_currency) flags.push("pay_not_comparable");     // another/unknown currency: keep the job, neither filter nor rank on pay
  else {
    const annual = annualPay(f.pay_max, f, hard.pay_currency);
    if (annual != null && hard.pay_floor != null && annual < hard.pay_floor) return { pass: false, reason: "pay_below_floor" };
  }

  // experience: the posting's stated minimum vs the user's ceiling. yoe_credits apply to requirement checks, not here
  // (a "4+ years" posting must still be excluded for a 3-year ceiling even with a credit).
  const stated = statedYoe(f);
  if (hard.max_yoe_required != null && stated != null && stated > hard.max_yoe_required) return { pass: false, reason: "yoe_too_high" };

  const need = requiredYoe(f, p.title);
  // a user who asked for Senior Associate roles is not cut by the experience the level/title merely implies for that grade
  const skipImplied = !!need?.implied && seniorAssociateExempt(hard, f.seniority, p.title);
  if (!skipImplied && hard.yoe_gap_cut != null && opts.candidateYoe != null && need && need.yoe - opts.candidateYoe >= hard.yoe_gap_cut) return { pass: false, reason: "yoe_gap" };

  return { pass: true, flags };
}
