/** Matching a phrase a user typed against a title or company name: whole words only. */
export const words = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9+#]+/).filter(Boolean);
export const stem = (w: string): string => (w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w);

/** A case-insensitive pattern for a phrase: whole words, any spacing or hyphens, last word singular or plural.
 *  Built from the words only, never from a supplied pattern. Valid in JavaScript and Postgres (migration 0026 builds the same). */
export function titlePattern(phrase: string): string {
  const w = words(phrase);
  const parts = w.map((x, i) => (i < w.length - 1 ? x : stem(x)).replaceAll("+", "\\+") + (i === w.length - 1 && !stem(x).endsWith("s") ? "s?" : ""));
  return `(?<![a-z0-9])${parts.join("[^a-z0-9+#]*")}(?![a-z0-9])`;
}

/** The patterns for a list of typed phrases; a phrase with no letters or digits matches nothing (not everything). */
export const phrasePatterns = (phrases: readonly string[] | undefined): string[] => (phrases ?? []).filter((p) => words(p).length).map(titlePattern);
export const containsPhrase = (text: string, phrases: readonly string[] | undefined): boolean => phrasePatterns(phrases).some((p) => new RegExp(p, "i").test(text));
