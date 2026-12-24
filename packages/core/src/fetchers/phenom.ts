import { HttpError } from "../http.js";
import { htmlToText, truncate } from "../text.js";
import { emptyResult, pageAllKnown, type FetchContext, type RawPosting, type SourceConfig, type SourceResult } from "../types.js";

// Phenom People career sites (BCG / BCG X): POST https://<host>/widgets {ddoKey: refineSearch} lists jobs (no full description);
// the job page embeds the posting as `phApp.ddo = {...}` JSON, which carries the description. Detail fetched only for postings not cached.
export interface PhenomConfig extends SourceConfig {
  host: string; /** key slug, e.g. "bcg" */ slug: string; /** locale path, e.g. "global/en" */ locale?: string; lang?: string; country?: string; pageId?: string;
  /** only keep postings whose location matches (source scope; the listing is still the full open set) */ detail_location_regex?: string; allow_zero?: boolean; max_jobs?: number;
}
interface PhJob { jobSeqNo?: string; jobId?: string; reqId?: string; title: string; location?: string; multi_location?: string[]; postedDate?: string; dateCreated?: string; type?: string; descriptionTeaser?: string; applyUrl?: string }

export const phenomKey = (c: PhenomConfig) => `phenom:${c.slug}`;
const PAGE = 100;

export function parseDdoJob(html: string): { description: string | null } | null {
  const m = html.match(/phApp\.ddo\s*=\s*(\{[\s\S]*?\});\s*phApp\./);
  if (!m) return null;
  try {
    const job = JSON.parse(m[1]!)?.jobDetail?.data?.job;
    return job ? { description: typeof job.description === "string" ? job.description : null } : null;
  } catch { return null; }
}

export async function fetchPhenom(c: PhenomConfig, ctx: FetchContext): Promise<SourceResult> {
  const key = phenomKey(c);
  const res = emptyResult(key, !!c.allow_zero);
  const locale = c.locale ?? "global/en";
  const scope = c.detail_location_regex ? new RegExp(c.detail_location_regex, "i") : null;
  const open = new Set<string>();
  try {
    let from = 0, total = Infinity, stopped = false;
    const all: PhJob[] = [];
    while (from < total && all.length < (c.max_jobs ?? 5000)) {
      const d = await ctx.http.postJson<{ refineSearch?: { totalHits?: number; data?: { jobs?: PhJob[] } } }>(`https://${c.host}/widgets`, {
        lang: c.lang ?? "en_global", deviceType: "desktop", country: c.country ?? "global", pageName: "search-results", ddoKey: "refineSearch", sortBy: "", subsearch: "", from, jobs: true, counts: true,
        all_fields: ["category", "country", "state", "city", "type"], size: PAGE, clearAll: false, jdsource: "facets", isSliderEnable: false, pageId: c.pageId ?? "page11", siteType: "external", keywords: "", global: true,
        selected_fields: {}, sort: { order: "desc", field: "postedDate" }, locationData: {},
      });
      const jobs = d?.refineSearch?.data?.jobs;
      if (!Array.isArray(jobs)) throw new Error(`unexpected Phenom response for ${c.host}: ${JSON.stringify(d).slice(0, 160)}`);
      total = d.refineSearch?.totalHits ?? jobs.length;
      if (!jobs.length) break;
      all.push(...jobs);
      from += jobs.length;
      // incremental (sorted by postedDate desc): stop at a page with nothing new; out-of-scope listings count as known
      if (pageAllKnown(ctx, jobs.map((j) => { const nid = j.jobSeqNo ?? j.jobId ?? j.reqId; const loc = j.multi_location?.length ? j.multi_location.join("; ") : j.location ?? null; return !nid || (scope && loc && !scope.test(loc)) ? null : `${key}:${nid}`; }))) { stopped = true; break; }
    }
    const complete = !ctx.incremental && !stopped && all.length >= total;
    for (const j of all) {
      const nid = j.jobSeqNo ?? j.jobId ?? j.reqId;
      if (!nid || !j.title) { res.warnings.push(`listing without id/title skipped`); continue; }
      const id = `${key}:${nid}`;
      if (open.has(id)) continue;
      res.scanned++; open.add(id);
      const loc = j.multi_location?.length ? j.multi_location.join("; ") : j.location ?? null;
      if (scope && loc && !scope.test(loc)) continue;
      const url = `https://${c.host}/${locale}/job/${nid}`;
      const posted = j.postedDate?.slice(0, 10) ?? j.dateCreated?.slice(0, 10) ?? null;
      const feedMeta: Record<string, string | number | boolean | null> = j.type ? { employment_type: j.type } : {};
      const base = { id, company: c.name, title: j.title.trim(), location: loc, url, posted, viaAggregator: false, feedMeta } satisfies Omit<RawPosting, "description">;
      if (ctx.knownDetail.has(id)) { res.postings.push({ ...base, description: null }); continue; }
      let description: string | null = null;
      try { description = parseDdoJob(await ctx.http.getText(url))?.description ?? null; }
      catch (e) { if (e instanceof HttpError && e.status >= 500) throw e; res.warnings.push(`${id}: detail fetch failed (${(e as Error).message})`); }
      res.postings.push({ ...base, description: truncate(htmlToText(description ?? j.descriptionTeaser ?? "")) });
    }
    res.openIds = complete ? [...open] : null;
  } catch (e) {
    return { ...res, ok: false, error: `${(e as Error).name}: ${(e as Error).message}`, openIds: null };
  }
  return res;
}
