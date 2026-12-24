/** Country names as postings and users write them, reduced to one code, for "is this job only open somewhere else?". */
const ALIASES: Record<string, string> = {
  usa: "US", "u.s.": "US", "u.s.a.": "US", "united states of america": "US", america: "US",
  uk: "GB", england: "GB", scotland: "GB", wales: "GB", "northern ireland": "GB", "great britain": "GB",
  "czech republic": "CZ", korea: "KR", "south korea": "KR", uae: "AE", "hong kong": "HK", turkey: "TR", vietnam: "VN", russia: "RU",
  emea: "REGION", europe: "REGION", "european union": "REGION", eu: "REGION", apac: "REGION", "asia pacific": "REGION", latam: "REGION", "latin america": "REGION",
};

let byName: Map<string, string> | null = null;
let codes: Set<string> | null = null;
function build() {
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  byName = new Map(); codes = new Set();
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (const a of A) for (const b of A) {
    const code = a + b;
    let name: string | undefined;
    try { name = names.of(code); } catch { continue; }
    if (!name || name === code) continue;
    const current = Intl.getCanonicalLocales(`und-${code}`)[0]!.slice(4);     // retired codes (UK, BU) read as today's
    codes.add(code); byName.set(name.toLowerCase(), current);
  }
  for (const [k, v] of Object.entries(ALIASES)) byName.set(k, v);
}

/** The ISO code ("REGION" for a many-country region), or null when the text names no country. */
export function countryCode(text: string | null | undefined): string | null {
  const s = text?.trim();
  if (!s) return null;
  if (!byName) build();
  const up = s.toUpperCase();
  if (up === "UK") return "GB";
  if (s.length === 2) return codes!.has(up) ? up : null;
  return byName!.get(s.toLowerCase()) ?? null;
}
