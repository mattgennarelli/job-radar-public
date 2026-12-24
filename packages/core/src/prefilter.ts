import type { CriteriaConfig } from "./criteria.js";

/**
 * Pre-extraction filter: decide from RAW feed fields (title, location text, company) whether a posting could
 * possibly match ANY active user, before spending an LLM call on it. Everything is derived from the users'
 * criteria (plus an operator noise list in data/prefilter.yaml); nothing is keyed to a particular user.
 * A posting is skipped only if EVERY active user's rules reject it. Unknown/ambiguous raw text always passes.
 */
export interface RawForPrefilter { title: string; location: string | null; company: string }
export type PrefilterVerdict = { keep: true } | { keep: false; reason: string };

const STATES: Record<string, string> = {
  AL: "alabama", AK: "alaska", AZ: "arizona", AR: "arkansas", CA: "california", CO: "colorado", CT: "connecticut", DE: "delaware", DC: "district of columbia",
  FL: "florida", GA: "georgia", HI: "hawaii", ID: "idaho", IL: "illinois", IN: "indiana", IA: "iowa", KS: "kansas", KY: "kentucky", LA: "louisiana", ME: "maine",
  MD: "maryland", MA: "massachusetts", MI: "michigan", MN: "minnesota", MS: "mississippi", MO: "missouri", MT: "montana", NE: "nebraska", NV: "nevada",
  NH: "new hampshire", NJ: "new jersey", NM: "new mexico", NY: "new york", NC: "north carolina", ND: "north dakota", OH: "ohio", OK: "oklahoma", OR: "oregon",
  PA: "pennsylvania", RI: "rhode island", SC: "south carolina", SD: "south dakota", TN: "tennessee", TX: "texas", UT: "utah", VT: "vermont", VA: "virginia",
  WA: "washington", WV: "west virginia", WI: "wisconsin", WY: "wyoming",
};

const UNCERTAIN_LOCATION = /\b(remote|hybrid|anywhere|nationwide|multiple|various|several|locations?|global|worldwide)\b|\b\d+\s+locations?\b/i;
const INTERN_TITLE = /\b(intern|internship|co-?op|summer analyst|summer associate)\b/i;

type Geo = { city?: string; state?: string; country?: string };

const hasWord = (text: string, w: string) => new RegExp(`(^|[^\\p{L}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}])`, "iu").test(text);
const stateTokens = (state?: string): string[] => {
  if (!state) return [];
  const up = state.toUpperCase();
  return STATES[up] ? [up, STATES[up]!] : [state.toLowerCase()];
};
const mentionsState = (text: string, state?: string) =>
  stateTokens(state).some((t) => (t.length === 2 ? new RegExp(`(^|[^A-Za-z])${t}($|[^A-Za-z])`).test(text) : hasWord(text, t)));

/** Does a (single-place) raw location segment fall inside a geo spec? City must match when given; state only when given alone. */
function segmentInGeo(seg: string, g: Geo): boolean {
  if (g.city && !hasWord(seg, g.city)) return false;
  if (!g.city && g.state) return mentionsState(seg, g.state);
  return !!(g.city || g.state || g.country);
}

function locationReason(h: CriteriaConfig["hard"], loc: string | null): string | null {
  if (!loc || UNCERTAIN_LOCATION.test(loc)) return null;              // cannot tell from raw text: let extraction decide
  const segments = loc.split(/[;|]/).map((s) => s.trim()).filter(Boolean);
  if (h.location_mode === "anywhere") {
    return h.locations_excluded?.length && segments.length && segments.every((seg) => h.locations_excluded!.some((g) => segmentInGeo(seg, g)))
      ? "location_excluded" : null;
  }
  // The listing is near the user if any segment names one of the user's cities (or their state when no city is given)...
  const near = segments.some((seg) => h.locations.some((g) => segmentInGeo(seg, g)));
  // ...or it only names the user's state ("Illinois, United States") without a city, so the city is unknown.
  const stateOnly = h.locations.some((g) => g.state && mentionsState(loc, g.state)) && !/\w+,\s*[A-Z]{2}\b/.test(loc);
  return near || stateOnly ? null : "location";
}

function userReason(c: CriteriaConfig, p: RawForPrefilter): string | null {
  const h = c.hard;
  const t = p.title.toLowerCase();
  if (h.company_block?.some((x) => p.company.toLowerCase().includes(x.toLowerCase()))) return "company_blocked";
  if (h.title_exclude?.some((x) => t.includes(x.toLowerCase()))) return "title_excluded";
  if (h.seniority_excluded.includes("intern") && INTERN_TITLE.test(p.title)) return "intern_excluded";
  return locationReason(h, p.location);
}

/** `noiseWords`: operator list of title words nobody wants (teller, cashier…). A word is ignored if any user's enabled category text mentions it. */
export function buildPrefilter(users: CriteriaConfig[], noiseWords: string[] = []): (p: RawForPrefilter) => PrefilterVerdict {
  const wanted = users.flatMap((u) => u.categories.filter((c) => c.enabled).map((c) => `${c.name} ${c.description}`.toLowerCase())).join(" ");
  const noise = noiseWords.filter((w) => !wanted.includes(w.toLowerCase()));
  return (p) => {
    if (!users.length) return { keep: true };
    if (noise.some((w) => hasWord(p.title, w))) return { keep: false, reason: "title_noise" };
    const reasons = users.map((u) => userReason(u, p));
    if (reasons.some((r) => r === null)) return { keep: true };
    return { keep: false, reason: [...new Set(reasons as string[])].sort().join("+") };
  };
}
