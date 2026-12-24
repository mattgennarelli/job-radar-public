export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Text embedded for a category: its name and description (what the user wrote). */
export const categoryEmbedText = (c: { name: string; description: string }) => `${c.name}: ${c.description}`;

/** Text embedded for a posting: title, company, function tags, and the opening of the description. */
export const postingEmbedText = (p: { title: string; company: string; description: string | null; function_tags: string[] }) =>
  [p.title, p.company, p.function_tags.join(", "), (p.description ?? "").slice(0, 1500)].filter(Boolean).join("\n");
