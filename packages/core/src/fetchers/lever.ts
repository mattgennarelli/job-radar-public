import { htmlToText, truncate } from "../text.js";
import { emptyResult, type FetchContext, type SourceConfig, type SourceResult } from "../types.js";

export interface LeverConfig extends SourceConfig { slug: string; allow_zero?: boolean }
interface LvPosting {
  id: string; text: string; hostedUrl: string; createdAt?: number; workplaceType?: string;
  categories?: { location?: string; commitment?: string; team?: string; allLocations?: string[] };
  descriptionPlain?: string; additionalPlain?: string; lists?: { text: string; content: string }[];
  salaryRange?: { min?: number; max?: number; currency?: string; interval?: string };
}

export const leverKey = (c: LeverConfig) => `lever:${c.slug}`;

const fmt = (n: number) => n.toLocaleString("en-US");

export async function fetchLever(c: LeverConfig, ctx: FetchContext): Promise<SourceResult> {
  const key = leverKey(c);
  const res = emptyResult(key, !!c.allow_zero);
  try {
    const d = await ctx.http.getJson<LvPosting[]>(`https://api.lever.co/v0/postings/${c.slug}?mode=json`);
    if (!Array.isArray(d)) throw new Error("unexpected Lever response (not an array)");
    res.scanned = d.length;
    res.postings = d.map((j) => {
      const body = [
        j.descriptionPlain ?? "",
        ...(j.lists ?? []).map((l) => `${l.text}\n${htmlToText(l.content)}`),
        j.additionalPlain ?? "",
      ].filter(Boolean).join("\n\n");
      const s = j.salaryRange;
      const feedMeta: Record<string, string | number | boolean | null> = {};
      if (s?.min != null && s?.max != null)
        feedMeta.pay_text = `${s.currency ?? ""} ${fmt(s.min)}–${fmt(s.max)} ${s.interval ?? ""}`.trim();
      if (j.categories?.commitment) feedMeta.employment_type = j.categories.commitment;
      if (j.workplaceType) feedMeta.workplace = j.workplaceType;
      const locs = j.categories?.allLocations?.length ? j.categories.allLocations.join("; ") : j.categories?.location;
      return {
        id: `${key}:${j.id}`, company: c.name, title: j.text.trim(), location: locs?.trim() || null,
        url: j.hostedUrl, posted: j.createdAt ? new Date(j.createdAt).toISOString() : null,
        description: truncate(body), viaAggregator: false, feedMeta,
      };
    });
    res.openIds = res.postings.map((p) => p.id);
  } catch (e) {
    return { ...res, ok: false, error: `${(e as Error).name}: ${(e as Error).message}` };
  }
  return res;
}
