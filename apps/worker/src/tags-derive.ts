import Anthropic from "@anthropic-ai/sdk";
import type pg from "pg";
import { deriveCategoryTags, EXTRACT_MODEL, specificTags, type TagLLM } from "@job-radar/core";
import { recordSpend } from "./ledger.js";

/** Function tags on open postings with at least `minCount` uses, most common first. This is the vocabulary categories are mapped onto. */
export async function tagVocabulary(pool: pg.Pool, minCount = 20): Promise<{ tag: string; n: number }[]> {
  return (await pool.query<{ tag: string; n: number }>(
    `select t tag, count(*)::int n from posting_extracts e join postings p on p.id = e.posting_id and p.closed_at is null, jsonb_array_elements_text(e.facts->'function_tags') t group by t having count(*) >= $1 order by n desc, t`, [minCount])).rows;
}

export { deriveCategoryTags, type TagLLM };
export const anthropicTagLLM = (client = new Anthropic()): TagLLM => async (system, user) => {
  const r = await client.messages.create({ model: EXTRACT_MODEL, max_tokens: 600, system, messages: [{ role: "user", content: user }] });
  await recordSpend(EXTRACT_MODEL, { input: r.usage.input_tokens, output: r.usage.output_tokens, cacheRead: r.usage.cache_read_input_tokens ?? 0, calls: 1 }, { purpose: "tags", oneTime: true });
  return r.content.map((b) => (b.type === "text" ? b.text : "")).join("");
};

/** Fill in function_tags for every enabled category that has none (or is marked derived), so no per-user hand editing is needed. Returns the updated config. */
export async function deriveMissingTags<C extends { categories: { name: string; description: string; function_tags: string[]; tags_source?: "manual" | "derived" }[] }>(pool: pg.Pool, config: C, llm: TagLLM, opts: { force?: boolean; minCount?: number } = {}): Promise<{ config: C; derived: { category: string; tags: string[] }[] }> {
  const derived: { category: string; tags: string[] }[] = [];
  let vocab: { tag: string; n: number }[] | null = null;
  const categories = [];
  for (const c of config.categories) {
    if (c.function_tags.length && c.tags_source !== "derived" && !opts.force) { categories.push(c); continue; }
    vocab ??= specificTags(await tagVocabulary(pool, opts.minCount), process.env.TAG_MAX_OPEN_POSTINGS);
    const tags = await deriveCategoryTags(llm, vocab, c);
    derived.push({ category: c.name, tags });
    categories.push(tags.length ? { ...c, function_tags: tags, tags_source: "derived" as const } : c);
  }
  return { config: { ...config, categories }, derived };
}
