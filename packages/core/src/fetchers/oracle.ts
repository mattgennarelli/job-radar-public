import { HttpError } from "../http.js";
import { htmlToText, truncate } from "../text.js";
import { emptyResult, pageAllKnown, type FetchContext, type RawPosting, type SourceConfig, type SourceResult } from "../types.js";

// Oracle Recruiting Cloud (Oracle Cloud HCM candidate experience: <pod>.fa.<dc>.oraclecloud.com/hcmUI/CandidateExperience/en/sites/<site>).
// The careers site is a JS app over a public, unauthenticated REST API:
//   list:   GET /hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList.secondaryLocations
//               &finder=findReqs;siteNumber=<site>,limit=<n>,offset=<k>,sortBy=POSTING_DATES_DESC   -> items[0].{TotalJobsCount, requisitionList[]}
//   detail: GET /hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?expand=all&onlyData=true&finder=ById;Id="<id>",siteNumber=<site>
// One keyword-less enumeration per site (the complete open set closed-detection needs); detail only for postings not already cached.
export interface OracleConfig extends SourceConfig {
  host: string; /** key slug, e.g. "grantthornton" */ slug: string; site?: string; sites?: string[];
  allow_zero?: boolean; max_jobs?: number;
}
interface Req { Id?: string; Title?: string; PostedDate?: string | null; PrimaryLocation?: string | null; secondaryLocations?: { Name?: string | null }[]; WorkplaceType?: string | null; ShortDescriptionStr?: string | null }
interface ListResp { items?: { TotalJobsCount?: number; requisitionList?: Req[] }[] }
interface Detail { ExternalDescriptionStr?: string | null; ExternalResponsibilitiesStr?: string | null; ExternalQualificationsStr?: string | null; CorporateDescriptionStr?: string | null; JobSchedule?: string | null; WorkplaceType?: string | null }

export const oracleKey = (c: OracleConfig) => `oracle:${c.slug}`;
const PAGE = 100;
const API = (host: string) => `https://${host}/hcmRestApi/resources/latest`;

export const oracleListUrl = (host: string, site: string, offset: number, limit = PAGE) =>
  `${API(host)}/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList.secondaryLocations&finder=findReqs;siteNumber=${encodeURIComponent(site)},limit=${limit},offset=${offset},sortBy=POSTING_DATES_DESC`;
export const oracleDetailUrl = (host: string, site: string, id: string) =>
  `${API(host)}/recruitingCEJobRequisitionDetails?expand=all&onlyData=true&finder=ById;Id=%22${encodeURIComponent(id)}%22,siteNumber=${encodeURIComponent(site)}`;
export const oracleJobUrl = (host: string, site: string, id: string) => `https://${host}/hcmUI/CandidateExperience/en/sites/${site}/job/${id}`;

/** Every requisition on one site. `complete` only when the listing returned exactly as many distinct ids as TotalJobsCount. */
export async function listOracleSite(ctx: FetchContext, c: OracleConfig, site: string): Promise<{ reqs: Req[]; total: number; complete: boolean }> {
  const key = oracleKey(c);
  const reqs: Req[] = []; const seen = new Set<string>();
  let offset = 0, total: number | null = null, repeated = false, stopped = false;
  const max = c.max_jobs ?? 5000;
  for (;;) {
    const d = await ctx.http.getJson<ListResp>(oracleListUrl(c.host, site, offset));
    const page = d?.items?.[0];
    if (!page || !Array.isArray(page.requisitionList)) throw new Error(`unexpected Oracle Recruiting response for ${c.host}/${site}: ${JSON.stringify(d).slice(0, 160)}`);
    total ??= page.TotalJobsCount ?? 0;
    const fresh = page.requisitionList.filter((r) => r.Id && !seen.has(r.Id));
    if (page.requisitionList.length > 0 && fresh.length === 0) { repeated = true; break; }
    for (const r of fresh) { seen.add(r.Id!); reqs.push(r); }
    offset += page.requisitionList.length;
    if (page.requisitionList.length === 0 || offset >= total || reqs.length >= max) break;
    if (pageAllKnown(ctx, fresh.map((r) => `${key}:${r.Id}`))) { stopped = true; break; }      // incremental (sorted newest first): nothing new below
  }
  return { reqs, total: total ?? 0, complete: !stopped && !repeated && reqs.length >= (total ?? 0) };
}

export async function fetchOracle(c: OracleConfig, ctx: FetchContext): Promise<SourceResult> {
  const key = oracleKey(c);
  const res = emptyResult(key, !!c.allow_zero);
  const sites = c.sites ?? (c.site ? [c.site] : []);
  if (!sites.length) return { ...res, ok: false, error: `oracle source ${key} has no site`, openIds: null };
  const open = new Set<string>();
  let complete = !ctx.incremental;
  try {
    for (const site of sites) {
      const l = await listOracleSite(ctx, c, site);
      if (!l.complete && !ctx.incremental) { complete = false; res.warnings.push(`${site}: listing incomplete (${l.reqs.length}/${l.total}); not used to close postings`); }
      for (const r of l.reqs) {
        if (!r.Title) { res.warnings.push(`listing ${r.Id} without title skipped`); continue; }
        const id = `${key}:${r.Id}`;
        if (open.has(id)) continue;                                             // same requisition on two sites (e.g. BDO entry-level + experienced)
        res.scanned++; open.add(id);
        const locs = [r.PrimaryLocation, ...(r.secondaryLocations ?? []).map((s) => s.Name)].filter((x): x is string => !!x?.trim());
        const feedMeta: Record<string, string | number | boolean | null> = {};
        if (r.WorkplaceType) feedMeta.workplace = r.WorkplaceType;
        const base = { id, company: c.name, title: r.Title.trim(), location: locs.length ? [...new Set(locs)].join("; ") : null, url: oracleJobUrl(c.host, site, r.Id!), posted: r.PostedDate?.slice(0, 10) ?? null, viaAggregator: false, feedMeta } satisfies Omit<RawPosting, "description">;
        if (ctx.knownDetail.has(id)) { res.postings.push({ ...base, description: null }); continue; }
        let d: Detail | undefined;
        try { d = (await ctx.http.getJson<{ items?: Detail[] }>(oracleDetailUrl(c.host, site, r.Id!)))?.items?.[0]; }
        catch (e) { if (e instanceof HttpError && e.status >= 500) throw e; res.warnings.push(`${id}: detail fetch failed (${(e as Error).message})`); }
        if (d?.JobSchedule) feedMeta.employment_type = d.JobSchedule;
        const html = [d?.ExternalDescriptionStr, d?.ExternalResponsibilitiesStr, d?.ExternalQualificationsStr].filter((x) => x && x.trim()).join("\n") || r.ShortDescriptionStr || "";
        res.postings.push({ ...base, description: truncate(htmlToText(html)) });
      }
    }
    res.openIds = complete ? [...open] : null;
  } catch (e) {
    return { ...res, ok: false, error: `${(e as Error).name}: ${(e as Error).message}`, openIds: null };
  }
  return res;
}
