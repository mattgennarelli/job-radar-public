import { stem, titlePattern, words } from "./phrases.js";
/** Model prompts used when a profile or category is set up (worker setup commands and the web app). The caller supplies the model. */
export type TagLLM = (system: string, user: string) => Promise<string>;

export const RESUME_SYSTEM = `You read a resume and return JSON only, using only what the resume states (never infer or invent): {"name": string|null, "summary": "one sentence", "education": [{"school","degree","field","year"}], "experience": [{"employer","title","start","end","note","kind"}], "skills": [string], "certifications": [{"name","status"}]}. "status" is "held" or "in progress". "experience" holds jobs and internships; "kind" is "work" or "internship". Coursework, projects, clubs, fraternities, volunteering and student leadership are not jobs: leave them out, or give them kind "other" if the resume lists them under experience. Degrees go in "education" only. Dates as written. Leave a field null/empty when the resume does not say.`;

const TAG_SYSTEM = `You map a job-search category onto a fixed vocabulary of job function tags. Given the category name, its description and the vocabulary, return the tags (copied exactly from the vocabulary) that postings in this category would carry, strongest signal first. Prefer specific tags over generic ones; include generic ones (e.g. "operations", "marketing") only when the description clearly covers the whole function. Respect exclusions in the description ("NOT ..."). Return JSON only: {"tags": ["tag", ...]} with at most 18 tags.`;

export interface TagCount { tag: string; /** open postings carrying the tag */ n: number }

/** A tag on more open postings than this says too little to search by ("operations"): it is never offered or kept. */
export const DEFAULT_TAG_MAX_POSTINGS = 1500;
/** `limit` is the TAG_MAX_OPEN_POSTINGS setting when set. */
export const tagLimit = (limit?: string | number): number => (Number(limit) > 0 ? Number(limit) : DEFAULT_TAG_MAX_POSTINGS);
/** The vocabulary without the too-broad tags. */
export function specificTags(vocab: TagCount[], limit?: string | number): TagCount[] {
  const max = tagLimit(limit);
  return vocab.filter((v) => v.n <= max);
}

/**
 * Tags for one category: the model picks from the vocabulary; anything not in it is dropped, order kept. Pass the
 * vocabulary through `specificTags` first; an empty result means no specific tag fits and the category can't be saved as is.
 */
export async function deriveCategoryTags(llm: TagLLM, vocab: TagCount[], cat: { name: string; description: string }, max = 18): Promise<string[]> {
  const known = new Set(vocab.map((v) => v.tag));
  const text = await llm(TAG_SYSTEM, `Category: ${cat.name}\nDescription: ${cat.description}\n\nVocabulary (tag:count): ${vocab.map((v) => `${v.tag}:${v.n}`).join(" ")}`);
  let tags: unknown;
  try { tags = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)).tags; } catch { return []; }
  const out: string[] = [];
  for (const t of Array.isArray(tags) ? tags : []) if (typeof t === "string" && known.has(t) && !out.includes(t)) out.push(t);
  return out.slice(0, max);
}

const SEARCH_SYSTEM = `${TAG_SYSTEM.replace('Return JSON only: {"tags": ["tag", ...]} with at most 18 tags.', "")}Also return "titles": the job titles the category name and description themselves name (for example "data analyst"), each copied in the user's own words. A title names a role someone is hired as. A field, industry, activity or skill on its own is not a title. Never add a title the user did not write. Return JSON only: {"tags": ["tag", ...], "titles": ["title", ...]} with at most 18 tags and 12 titles.`;


/** Only titles the user actually wrote: every word must be in the category's name or description. */
export function cleanTitles(titles: unknown, cat: { name: string; description: string }): string[] {
  const said = new Set(words(`${cat.name} ${cat.description}`).map(stem));
  const out: string[] = [];
  for (const t of Array.isArray(titles) ? titles : []) {
    if (typeof t !== "string" || t.length > 60) continue;
    const w = words(t), clean = w.join(" ");
    if (clean.length >= 3 && w.every((x) => said.has(stem(x))) && !out.includes(clean)) out.push(clean);
  }
  return out.slice(0, 12);
}

/**
 * What one category searches for. Specific tags win: broad ones are dropped, as before. When every tag the model picks is
 * too broad (or none fits), the broad tags are kept only together with a title requirement. Both lists empty = unusable.
 */
export async function deriveCategorySearch(llm: TagLLM, vocab: TagCount[], cat: { name: string; description: string }, max = DEFAULT_TAG_MAX_POSTINGS): Promise<{ tags: string[]; titles: string[] }> {
  const count = new Map(vocab.map((v) => [v.tag, v.n]));
  const text = await llm(SEARCH_SYSTEM, `Category: ${cat.name}\nDescription: ${cat.description}\n\nVocabulary (tag:count): ${vocab.map((v) => `${v.tag}:${v.n}`).join(" ")}`);
  let parsed: { tags?: unknown; titles?: unknown };
  try { parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch { return { tags: [], titles: [] }; }
  const picked = [...new Set((Array.isArray(parsed.tags) ? parsed.tags : []).filter((t): t is string => typeof t === "string" && count.has(t)))].slice(0, 18);
  const specific = picked.filter((t) => count.get(t)! <= max);
  if (specific.length) return { tags: specific, titles: [] };
  const titles = cleanTitles(parsed.titles, cat);
  return titles.length ? { tags: picked, titles } : { tags: [], titles: [] };
}

interface Searched { function_tags: string[]; tags_source?: "manual" | "derived"; title_include?: string[] }
/** A tool-made category that also requires a title (hand-written title rules keep applying only after grading). */
export const titleGated = (c: Searched): boolean => c.tags_source === "derived" && !!c.title_include?.length;
/** Is a posting worth grading for this category? Tag overlap; a title-gated category also needs the title (and needs no tag if it has none). */
export function categoryAdmits(c: Searched, tags: string[], title: string): boolean {
  const overlap = c.function_tags.some((t) => tags.includes(t));
  if (!titleGated(c)) return overlap;
  return (!c.function_tags.length || overlap) && c.title_include!.some((p) => new RegExp(p, "i").test(title));
}
