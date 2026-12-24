import { htmlToText, truncate } from "../text.js";
import { emptyResult, type FetchContext, type SourceConfig, type SourceResult } from "../types.js";

export interface GreenhouseConfig extends SourceConfig { token: string; allow_zero?: boolean }
interface GhJob { id: number; title: string; absolute_url: string; location?: { name?: string } | null; first_published?: string; updated_at?: string; content?: string }

export const greenhouseKey = (c: GreenhouseConfig) => `greenhouse:${c.token}`;

export async function fetchGreenhouse(c: GreenhouseConfig, ctx: FetchContext): Promise<SourceResult> {
  const key = greenhouseKey(c);
  const res = emptyResult(key, !!c.allow_zero);
  try {
    const d = await ctx.http.getJson<{ jobs?: GhJob[] }>(`https://boards-api.greenhouse.io/v1/boards/${c.token}/jobs?content=true`);
    if (!Array.isArray(d?.jobs)) throw new Error("unexpected Greenhouse response (no jobs array)");
    res.scanned = d.jobs.length;
    res.postings = d.jobs.map((j) => ({
      id: `${key}:${j.id}`, company: c.name, title: j.title.trim(),
      location: j.location?.name?.trim() || null,
      url: j.absolute_url, posted: j.first_published ?? j.updated_at ?? null,
      description: truncate(htmlToText(j.content, { escaped: true })),
      viaAggregator: false, feedMeta: {},
    }));
    res.openIds = res.postings.map((p) => p.id);          // closed jobs are not returned
  } catch (e) {
    return { ...res, ok: false, error: `${(e as Error).name}: ${(e as Error).message}` };
  }
  return res;
}
