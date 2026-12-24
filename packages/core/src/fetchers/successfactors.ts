import { HttpError } from "../http.js";
import { htmlToText, truncate } from "../text.js";
import { emptyResult, pageAllKnown, type FetchContext, type RawPosting, type SourceConfig, type SourceResult } from "../types.js";

// SAP SuccessFactors "jobs2web" career sites (EY): server-rendered search pages (/<path>/search/?q=&startrow=N, 25 rows each) plus a
// job page per posting (schema.org markup + .jobdescription). `facet_values` enumerates one search per country code (optionsFacetsDD_country).
export interface SuccessFactorsConfig extends SourceConfig {
  host: string; /** site path, e.g. "ey" */ path: string; slug: string;
  /** optionsFacetsDD_country values to enumerate (source scope). Omitted = the whole site. */ countries?: string[];
  allow_zero?: boolean; max_jobs?: number; page_size?: number;
}

export const successFactorsKey = (c: SuccessFactorsConfig) => `successfactors:${c.slug}`;
const ROW = /<tr class="data-row">([\s\S]*?)<\/tr>/g;

export interface SfRow { id: string; path: string; title: string; location: string | null }
export function parseSearchPage(html: string): { rows: SfRow[]; total: number | null } {
  const total = html.match(/Results <b>[\d,]+\s*[–-]\s*[\d,]+<\/b> of <b>([\d,]+)<\/b>/)?.[1];
  const rows: SfRow[] = [];
  for (const m of html.matchAll(ROW)) {
    const a = m[1]!.match(/<a[^>]*href="([^"]+)"[^>]*class="jobTitle-link"[^>]*>([^<]+)<\/a>/) ?? m[1]!.match(/<a[^>]*class="jobTitle-link"[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/);
    if (!a) continue;
    const id = a[1]!.replace(/\/+$/, "").split("/").pop()!;
    const loc = m[1]!.match(/<span class="jobLocation">\s*([\s\S]*?)\s*(?:<small|<\/span>)/)?.[1]?.replace(/\s+/g, " ").trim() || null;
    rows.push({ id, path: a[1]!, title: htmlToText(a[2]!).trim(), location: loc });
  }
  return { rows, total: total ? Number(total.replace(/,/g, "")) : null };
}

export function parseJobPage(html: string): { description: string | null; posted: string | null } {
  const d = html.match(/<span class="jobdescription"[^>]*>([\s\S]*?)<\/span>\s*<\/div>\s*<\/div>/) ?? html.match(/<span class="jobdescription"[^>]*>([\s\S]*?)<\/span>\s*<\/span>/);
  const posted = html.match(/itemprop="datePosted"[^>]*content="([^"]+)"/)?.[1] ?? html.match(/content="([^"]+)"[^>]*itemprop="datePosted"/)?.[1] ?? null;
  const t = posted ? new Date(posted.replace(/ UTC /, " GMT ")) : null;     // SF renders e.g. "Sun Nov 08 00:00:00 UTC 2026"
  return { description: d ? d[1]! : null, posted: t && !Number.isNaN(+t) ? t.toISOString().slice(0, 10) : null };
}

export async function fetchSuccessFactors(c: SuccessFactorsConfig, ctx: FetchContext): Promise<SourceResult> {
  const key = successFactorsKey(c);
  const res = emptyResult(key, !!c.allow_zero);
  const open = new Set<string>();
  let complete = true;
  try {
    for (const country of c.countries ?? [null]) {
      const rows: SfRow[] = [];
      let start = 0, total: number | null = null, stopped = false;
      for (;;) {
        const html = await ctx.http.getText(`https://${c.host}/${c.path}/search/?q=${country ? `&optionsFacetsDD_country=${encodeURIComponent(country)}` : ""}&sortColumn=referencedate&sortDirection=desc&startrow=${start}`);
        const page = parseSearchPage(html);
        total ??= page.total;
        if (!page.rows.length) break;
        const fresh = page.rows.filter((r) => !rows.some((x) => x.id === r.id));
        if (!fresh.length) break;
        rows.push(...fresh);
        start += c.page_size ?? 25;
        if (pageAllKnown(ctx, fresh.map((r) => `${key}:${r.id}`))) { stopped = true; break; }     // incremental (sorted by date desc): nothing new below
        if ((total != null && rows.length >= total) || rows.length >= (c.max_jobs ?? 5000)) break;
      }
      if (stopped || ctx.incremental || (total != null && rows.length < total)) complete = false;
      for (const r of rows) {
        const id = `${key}:${r.id}`;
        if (open.has(id)) continue;
        open.add(id); res.scanned++;
        const url = new URL(r.path, `https://${c.host}`).toString();
        const base = { id, company: c.name, title: r.title, location: r.location, url, viaAggregator: false, feedMeta: {} } satisfies Omit<RawPosting, "description" | "posted">;
        if (ctx.knownDetail.has(id)) { res.postings.push({ ...base, posted: null, description: null }); continue; }
        try {
          const d = parseJobPage(await ctx.http.getText(url));
          res.postings.push({ ...base, posted: d.posted, description: truncate(htmlToText(d.description ?? "")) });
        } catch (e) {
          if (e instanceof HttpError && e.status >= 500) throw e;
          res.warnings.push(`${id}: detail fetch failed (${(e as Error).message})`);
        }
      }
    }
    res.openIds = complete ? [...open] : null;
  } catch (e) {
    return { ...res, ok: false, error: `${(e as Error).name}: ${(e as Error).message}`, openIds: null };
  }
  return res;
}
