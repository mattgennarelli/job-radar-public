/** Model prompts used when a profile or category is set up (worker setup commands and the web app). The caller supplies the model. */
export type TagLLM = (system: string, user: string) => Promise<string>;

export const RESUME_SYSTEM = `You read a resume and return JSON only, using only what the resume states (never infer or invent): {"name": string|null, "summary": "one sentence", "education": [{"school","degree","field","year"}], "experience": [{"employer","title","start","end","note","kind"}], "skills": [string], "certifications": [{"name","status"}]}. "status" is "held" or "in progress". "experience" holds jobs and internships; "kind" is "work" or "internship". Coursework, projects, clubs, fraternities, volunteering and student leadership are not jobs: leave them out, or give them kind "other" if the resume lists them under experience. Degrees go in "education" only. Dates as written. Leave a field null/empty when the resume does not say.`;

const TAG_SYSTEM = `You map a job-search category onto a fixed vocabulary of job function tags. Given the category name, its description and the vocabulary, return the tags (copied exactly from the vocabulary) that postings in this category would carry, strongest signal first. Prefer specific tags over generic ones; include generic ones (e.g. "operations", "marketing") only when the description clearly covers the whole function. Respect exclusions in the description ("NOT ..."). Return JSON only: {"tags": ["tag", ...]} with at most 18 tags.`;

export interface TagCount { tag: string; /** open postings carrying the tag */ n: number }

/** A tag on more open postings than this says too little to search by ("operations"): it is never offered or kept. */
export const DEFAULT_TAG_MAX_POSTINGS = 1500;
/** The vocabulary without the too-broad tags. `limit` is the TAG_MAX_OPEN_POSTINGS setting when set. */
export function specificTags(vocab: TagCount[], limit?: string | number): TagCount[] {
  const max = Number(limit) > 0 ? Number(limit) : DEFAULT_TAG_MAX_POSTINGS;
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
