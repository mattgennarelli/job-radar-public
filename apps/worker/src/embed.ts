// Embeddings are optional: stage 3 never gates on similarity below the cap (by design), so extraction
// runs fine without a key. Provider: Voyage (Anthropic's recommended embeddings partner), env VOYAGE_API_KEY.
import type pg from "pg";

export const EMBED_MODEL = "voyage-3.5";            // 1024 dims

export type Embedder = (texts: string[]) => Promise<number[][]>;

export function voyageEmbedder(apiKey: string, fetchImpl: typeof fetch = fetch): Embedder {
  return async (texts) => {
    const res = await fetchImpl("https://api.voyageai.com/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ input: texts, model: EMBED_MODEL, input_type: "document" }),
    });
    if (!res.ok) throw new Error(`voyage embeddings HTTP ${res.status}`);
    const d = (await res.json()) as { data: { embedding: number[]; index: number }[] };
    return d.data.sort((a, b) => a.index - b.index).map((x) => x.embedding);
  };
}

export const embedderFromEnv = (): Embedder | null => (process.env.VOYAGE_API_KEY ? voyageEmbedder(process.env.VOYAGE_API_KEY) : null);

/** Embed extracts that lack an embedding. Returns null (and does nothing) when no key is configured. */
export async function embedMissing(pool: pg.Pool, embed: Embedder | null, batch = 64): Promise<number | null> {
  if (!embed) return null;
  let n = 0;
  for (;;) {
    const rows = (await pool.query<{ posting_id: string; text: string }>(
      `select e.posting_id, concat_ws(E'\\n', p.title, e.facts->>'seniority', (e.facts->'function_tags')::text, left(p.description, 3000)) as text
         from posting_extracts e join postings p on p.id = e.posting_id where e.embedding is null limit $1`, [batch])).rows;
    if (!rows.length) return n;
    const vecs = await embed(rows.map((r) => r.text));
    for (const [k, r] of rows.entries())
      await pool.query("update posting_extracts set embedding = $2::vector, embedding_model = $3 where posting_id = $1", [r.posting_id, `[${vecs[k]!.join(",")}]`, EMBED_MODEL]);
    n += rows.length;
  }
}
