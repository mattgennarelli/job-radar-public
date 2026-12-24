const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", bull: "•", middot: "·", reg: "®", copy: "©", trade: "™",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/** HTML -> plain text. `escaped` = the feed HTML-escaped its HTML (Greenhouse `content`). */
export function htmlToText(html: string | null | undefined, opts: { escaped?: boolean } = {}): string {
  if (!html) return "";
  let s = opts.escaped ? decodeEntities(html) : html;
  s = s
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*(p|div|h[1-6]|ul|ol|tr)\s*>/gi, "\n")
    .replace(/<\s*li\b[^>]*>/gi, "\n- ")
    .replace(/<[^>]+>/g, "");
  s = decodeEntities(s).replace(/\u00a0/g, " ");
  return s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ").trim();
}

export function truncate(s: string, n = 12_000): string {
  return s.length <= n ? s : s.slice(0, n);
}

/** Normalized company + title + location: lowercase, strip punctuation, collapse whitespace. */
export function dedupeKey(company: string, title: string, location: string | null): string {
  const norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  return [company, title, location ?? ""].map(norm).join("|");
}

const COMPANY_NOISE = new Set(["llc", "lp", "llp", "inc", "ltd", "corp", "corporation", "co", "group", "advisory", "advisors", "the"]);

/** company stem + normalized title: identifies "the same posting" across sources regardless of location formatting. */
export function matchKey(company: string, title: string): string {
  const words = company.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
  while (words.length > 1 && COMPANY_NOISE.has(words[words.length - 1]!)) words.pop();
  const t = title.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  return `${words.join(" ")}|${t}`;
}

/** True when two location strings could describe the same place (either unknown, or they share a place token). */
export function locationsOverlap(a: string | null, b: string | null): boolean {
  if (!a || !b) return true;
  const toks = (s: string) => s.toLowerCase().split(/[;,]/).map((x) => x.trim()).filter((x) => x.length > 2);
  const bl = b.toLowerCase();
  return toks(a).some((t) => bl.includes(t)) || toks(b).some((t) => a.toLowerCase().includes(t));
}

const GENERIC_PLACE = ["remote", "hybrid", "onsite", "on-site", "nyc", "sf", "la", "dc", "us", "usa", "uk", "emea", "apac", "latam", "amer", "bay area", "greater", "metro", "multiple locations", "united states", "north america", "europe", "office", "hq", "area"];

/**
 * Title with city/region markers removed ("Deployed Engineer (Atlanta)" -> "Deployed Engineer") so one role posted per office collapses.
 * `places` = lowercase place words seen in extracted locations. Only parentheticals/suffixes made *entirely* of place words are removed.
 */
export function collapseTitle(title: string, places: ReadonlySet<string>): string {
  const isPlace = (frag: string) => {
    const words = frag.toLowerCase().replace(/[^\p{L}\p{N}\s&.-]/gu, " ").split(/[\s,/&]+/).filter(Boolean);
    return words.length > 0 && words.every((w) => places.has(w) || GENERIC_PLACE.includes(w) || /^[a-z]{2}$/.test(w) && places.has(w));
  };
  let t = title.replace(/\s*[([]([^)\]]*)[)\]]/g, (m, inner: string) => (isPlace(inner) || GENERIC_PLACE.some((g) => inner.toLowerCase().trim() === g) ? "" : m));
  const dash = t.match(/^(.*)\s+[-–—|]\s+([^-–—|]+)$/);
  if (dash && isPlace(dash[2]!)) t = dash[1]!;
  return t.replace(/\s+/g, " ").trim();
}
