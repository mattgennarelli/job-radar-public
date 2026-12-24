import { htmlToText, truncate } from "../text.js";
import { emptyResult, type FetchContext, type SourceConfig, type SourceResult } from "../types.js";

// Ashby public job-board API: GET https://api.ashbyhq.com/posting-api/job-board/{slug}?includeCompensation=true
export interface AshbyConfig extends SourceConfig { slug: string; allow_zero?: boolean }
interface AbJob {
  id: string; title: string; location?: string; secondaryLocations?: { location?: string }[];
  isListed?: boolean; isRemote?: boolean; workplaceType?: string; employmentType?: string;
  descriptionHtml?: string; descriptionPlain?: string; publishedAt?: string; jobUrl: string;
  compensation?: { compensationTierSummary?: string; scrapeableCompensationSalarySummary?: string };
}

export const ashbyKey = (c: AshbyConfig) => `ashby:${c.slug}`;

export async function fetchAshby(c: AshbyConfig, ctx: FetchContext): Promise<SourceResult> {
  const key = ashbyKey(c);
  const res = emptyResult(key, !!c.allow_zero);
  try {
    const d = await ctx.http.getJson<{ jobs?: AbJob[] }>(`https://api.ashbyhq.com/posting-api/job-board/${c.slug}?includeCompensation=true`);
    if (!Array.isArray(d?.jobs)) throw new Error("unexpected Ashby response (no jobs array)");
    const listed = d.jobs.filter((j) => j.isListed !== false);
    res.scanned = listed.length;
    res.postings = listed.map((j) => {
      const feedMeta: Record<string, string | number | boolean | null> = {};
      const pay = j.compensation?.scrapeableCompensationSalarySummary ?? j.compensation?.compensationTierSummary;
      if (pay) feedMeta.pay_text = pay;
      if (j.employmentType) feedMeta.employment_type = j.employmentType;
      if (j.workplaceType) feedMeta.workplace = j.workplaceType;
      else if (j.isRemote) feedMeta.workplace = "Remote";
      const locs = [j.location, ...(j.secondaryLocations ?? []).map((x) => x.location)].filter((x): x is string => !!x);
      return {
        id: `${key}:${j.id}`, company: c.name, title: j.title.trim(), location: locs.length ? [...new Set(locs)].join("; ") : null,
        url: j.jobUrl, posted: j.publishedAt ?? null,
        description: truncate(j.descriptionPlain?.trim() || htmlToText(j.descriptionHtml)),
        viaAggregator: false, feedMeta,
      };
    });
    res.openIds = res.postings.map((p) => p.id);
  } catch (e) {
    return { ...res, ok: false, error: `${(e as Error).name}: ${(e as Error).message}` };
  }
  return res;
}
