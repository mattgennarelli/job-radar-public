import { HttpError } from "../http.js";
import { htmlToText, truncate } from "../text.js";
import { emptyResult, pageAllKnown, type FetchContext, type RawPosting, type SourceConfig, type SourceResult } from "../types.js";

// Workday CXS: undocumented endpoint. One keyword-less enumeration per site (cheapest, and yields the complete
// open set closed-detection needs). Detail fetched only for postings not already cached.
const PAGE = 20;
const MULTI_LOC = /^\d+ Locations?$/i;
/** Extra passes over failed detail pages, after a pause, before giving up until the next run. */
export const DETAIL_RETRY_PASSES = 2;

export interface WorkdayConfig extends SourceConfig {
  host: string; tenant: string; site?: string; sites?: string[]; slug?: string;
  exclude_location_regex?: string; /** Tenants over the ~2,000 cap: enumerate one query per value of this facet (e.g. locationCountry), unioned and deduped; a value at/over the cap is sub-split by `sub_split_facet`. Facet-based, never keyword-based, because sources are shared across users. */ split_facet?: string; sub_split_facet?: string; /** Only enumerate facet values whose label matches (source scope, like detail_location_regex); anything else is neither fetched nor treated as open. */ split_include_regex?: string; /** Source scope: only fetch detail/store postings whose listed location matches (or is multi/unknown). The open set still comes from the full listing. */ detail_location_regex?: string; max_jobs?: number; allow_zero?: boolean;
}

interface Listing { title: string; externalPath: string; locationsText?: string }
interface Detail { jobPostingInfo: { title?: string; jobDescription?: string; location?: string; additionalLocations?: string[]; postedOn?: string; externalUrl?: string; timeType?: string } }

export const workdayKey = (c: WorkdayConfig) => `workday:${c.slug ?? c.tenant}`;
// Requisition id (after the last "_") survives title edits, which change the slug before it.
const nativeId = (path: string) => { const last = path.replace(/\/+$/, "").split("/").pop()!; return last.includes("_") ? last.slice(last.lastIndexOf("_") + 1) : last; };

// Workday caps enumeration (~2,000 results) and answers offsets past the cap with the FIRST page again.
// Any repeat, shortfall vs `total`, or total at/over the cap makes the listing incomplete -> never used to close postings.
const WORKDAY_CAP = 2000;

export interface FacetValue { descriptor?: string; id?: string; count?: number; facetParameter?: string; values?: FacetValue[] }
export interface FacetGroup { facetParameter?: string; descriptor?: string; values?: FacetValue[] }

/** `stopAt(page)`: incremental runs stop paging once it returns true (the listing is then incomplete by definition). */
export async function listWorkdaySite(ctx: FetchContext, c: WorkdayConfig, site: string, applied: Record<string, string[]> = {}, stopAt?: (page: Listing[]) => boolean): Promise<{ items: Listing[]; total: number; complete: boolean; facets: FacetGroup[]; stoppedEarly: boolean; pages: number }> {
  const url = `https://${c.host}/wday/cxs/${c.tenant}/${site}/jobs`;
  const max = c.max_jobs ?? WORKDAY_CAP;
  const items: Listing[] = [];
  const seen = new Set<string>();
  let offset = 0, total: number | null = null, repeated = false, facets: FacetGroup[] = [], stoppedEarly = false, pages = 0;
  for (;;) {
    pages++;
    const d = await ctx.http.postJson<{ total?: number; jobPostings?: Listing[]; facets?: FacetGroup[] }>(url, { appliedFacets: applied, limit: PAGE, offset, searchText: "" });
    if (!Array.isArray(d?.jobPostings)) throw new Error(`unexpected Workday response for ${url}: ${JSON.stringify(d).slice(0, 200)}`);
    if (total == null) facets = d.facets ?? [];
    total ??= d.total ?? 0;
    const fresh = d.jobPostings.filter((j) => !seen.has(j.externalPath));
    if (d.jobPostings.length > 0 && fresh.length === 0) { repeated = true; break; }      // past the cap: server replays page 1
    for (const j of fresh) { seen.add(j.externalPath); items.push(j); }
    offset += PAGE;
    if (d.jobPostings.length === 0 || offset >= total || items.length >= max) break;
    if (stopAt?.(fresh)) { stoppedEarly = true; break; }                                   // incremental: this page held nothing new
  }
  return { items, total, complete: !stoppedEarly && !repeated && items.length >= total && total < WORKDAY_CAP, facets, stoppedEarly, pages };
}

const flatValues = (g: FacetGroup | undefined): FacetValue[] => (g?.values ?? []).flatMap((v) => (v.values ? v.values : [v]));
const findFacet = (facets: FacetGroup[], param: string): FacetValue[] => {
  for (const g of facets) {
    if (g.facetParameter === param) return flatValues(g);
    for (const v of g.values ?? []) if (v.facetParameter === param) return v.values ?? [];     // nested (locationMainGroup -> locationCountry)
  }
  return [];
};

/**
 * Enumerate a site that exceeds the cap by facet. One query per facet value; each must stay under the cap (a value at/over it is
 * sub-split by sub_split_facet, and if still capped the listing is marked incomplete). Union + dedupe by externalPath. `complete`
 * (the only thing that lets a run close postings) requires every query uncapped AND the enumerated values to be the whole facet
 * (no split_include_regex scope narrowing is fine: scoped-out values are never stored, so nothing can be wrongly closed).
 */
export async function listWorkdaySplit(ctx: FetchContext, c: WorkdayConfig, site: string, stopAt?: (page: Listing[]) => boolean): Promise<{ items: Listing[]; complete: boolean; splits: { split: string; total: number; got: number; complete: boolean }[] }> {
  const root = await listWorkdaySite(ctx, { ...c, max_jobs: 1 }, site);
  const include = c.split_include_regex ? new RegExp(c.split_include_regex, "i") : null;
  const values = findFacet(root.facets, c.split_facet!).filter((v) => v.id && (!include || include.test(v.descriptor ?? "")));
  if (!values.length) throw new Error(`Workday facet ${c.split_facet} has no values for ${c.host}/${site}`);
  const byPath = new Map<string, Listing>();
  const splits: { split: string; total: number; got: number; complete: boolean }[] = [];
  let complete = true;
  const add = (items: Listing[]) => { for (const it of items) byPath.set(it.externalPath, it); };
  for (const v of values) {
    const q = { [c.split_facet!]: [v.id!] };
    const r = await listWorkdaySite(ctx, c, site, q, stopAt);
    if (r.stoppedEarly) { add(r.items); complete = false; splits.push({ split: v.descriptor ?? v.id!, total: r.total, got: r.items.length, complete: false }); continue; }   // incremental: nothing new further down
    if (r.complete) { add(r.items); splits.push({ split: v.descriptor ?? v.id!, total: r.total, got: r.items.length, complete: true }); continue; }
    const sub = c.sub_split_facet ? findFacet(r.facets, c.sub_split_facet).filter((x) => x.id) : [];
    if (!sub.length) { add(r.items); complete = false; splits.push({ split: v.descriptor ?? v.id!, total: r.total, got: r.items.length, complete: false }); continue; }
    for (const sv of sub) {
      const r2 = await listWorkdaySite(ctx, c, site, { ...q, [c.sub_split_facet!]: [sv.id!] }, stopAt);
      add(r2.items); complete &&= r2.complete;
      splits.push({ split: `${v.descriptor} / ${sv.descriptor}`, total: r2.total, got: r2.items.length, complete: r2.complete });
    }
  }
  return { items: [...byPath.values()], complete, splits };
}

export async function fetchWorkday(c: WorkdayConfig, ctx: FetchContext): Promise<SourceResult> {
  const key = workdayKey(c);
  const res = emptyResult(key, !!c.allow_zero);
  const exclude = c.exclude_location_regex ? new RegExp(c.exclude_location_regex, "i") : null;
  const scope = c.detail_location_regex ? new RegExp(c.detail_location_regex, "i") : null;
  const open = new Set<string>();
  let completeAll = !ctx.incremental;                       // an incremental run never vouches for the open set
  // incremental: a page is "known" when every listing on it is stored already, or is out of this source's location scope (never stored)
  const stopAt = ctx.incremental ? (page: Listing[]) => pageAllKnown(ctx, page.map((it) => {
    if (!it.externalPath) return null;
    if (scope && it.locationsText && !MULTI_LOC.test(it.locationsText) && !scope.test(it.locationsText)) return null;
    return `${key}:${nativeId(it.externalPath)}`;
  })) : undefined;
  type Task = { id: string; it: Listing; site: string; listUrl: string };
  let failed: (Task & { err: string })[] = [];
  /** Fetch one detail page and store the posting. Returns the error text when it should be retried. */
  const withDetail = async ({ id, it, site, listUrl }: Task): Promise<string | null> => {
    let detail: Detail;
    try {
      detail = await ctx.http.getJson<Detail>(`https://${c.host}/wday/cxs/${c.tenant}/${site}${it.externalPath}`);
    } catch (e) {
      if (e instanceof HttpError && e.status >= 500) throw e;     // source trouble: fail the source
      // a 404 won't come back: warn and move on. Throttling and network trouble are worth another pass.
      if (e instanceof HttpError && e.status !== 429) { res.warnings.push(`${id}: detail fetch failed (${e.message})`); return null; }
      return (e as Error).message;
    }
    const info = detail.jobPostingInfo;
    const locs = [...new Set([info.location, ...(info.additionalLocations ?? []), it.locationsText && !MULTI_LOC.test(it.locationsText) ? it.locationsText : null].filter((x): x is string => !!x))];
    const loc = locs.length ? locs.join("; ") : null;
    if (exclude && loc && exclude.test(loc)) return null;
    res.postings.push({
      id, company: c.name, title: info.title ?? it.title, location: loc,
      url: info.externalUrl ?? listUrl,
      posted: info.postedOn ?? null,
      description: truncate(htmlToText(info.jobDescription)),
      viaAggregator: false,
      feedMeta: info.timeType ? { employment_type: info.timeType } : {},
    });
    return null;
  };
  try {
    for (const site of c.sites ?? [c.site!]) {
      const { items, complete, splits } = c.split_facet ? await listWorkdaySplit(ctx, c, site, stopAt) : { ...(await listWorkdaySite(ctx, c, site, {}, stopAt)), splits: [] as { split: string; total: number; got: number; complete: boolean }[] };
      if (splits.length && !ctx.incremental) res.warnings.push(`split by ${c.split_facet}: ${splits.map((x) => `${x.split}=${x.got}/${x.total}${x.complete ? "" : " CAPPED"}`).join(", ")}`);
      completeAll &&= complete;
      for (const it of items) {
        if (!it.externalPath) { res.warnings.push(`listing without externalPath skipped: ${JSON.stringify(it).slice(0, 120)}`); continue; }   // seen on live tenants (non-postable placeholders)
        const id = `${key}:${nativeId(it.externalPath)}`;
        res.scanned++;
        open.add(id);
        const listUrl = `https://${c.host}/en-US/${site}${it.externalPath}`;
        const loc: string | null = it.locationsText && !MULTI_LOC.test(it.locationsText) ? it.locationsText : null;
        if (scope && it.locationsText && !MULTI_LOC.test(it.locationsText) && !scope.test(it.locationsText)) continue;   // out of this source's scope: listed (open) but not stored
        if (ctx.knownDetail.has(id)) {
          res.postings.push({ id, company: c.name, title: it.title, location: loc, url: listUrl, posted: null, description: null, viaAggregator: false, feedMeta: {} });
          continue;
        }
        const task = { id, it, site, listUrl };
        const err = await withDetail(task);
        if (err) failed.push({ ...task, err });
      }
    }
    for (let pass = 1; pass <= DETAIL_RETRY_PASSES && failed.length; pass++) {
      await ctx.http.pause((ctx.detailRetryPauseMs ?? 5_000) * pass);
      const again: typeof failed = [];
      for (const f of failed) { const err = await withDetail(f); if (err) again.push({ ...f, err }); }
      failed = again;
    }
  } catch (e) {
    return { ...res, ok: false, error: `${(e as Error).name}: ${(e as Error).message}`, openIds: null };
  }
  for (const f of failed) res.warnings.push(`${f.id}: detail fetch failed (${f.err})`);   // stays in the open set; the next full sweep retries it
  res.detailFailed = failed.length;
  res.openIds = completeAll ? [...open] : null;
  return res;
}
