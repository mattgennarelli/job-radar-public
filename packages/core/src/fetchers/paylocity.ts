import { htmlToText, truncate } from "../text.js";
import { emptyResult, type FetchContext, type SourceConfig, type SourceResult } from "../types.js";

// No API: the public board page embeds every job as JSON in `window.pageData = {...};`.
// Strict on purpose — a shape change is a source error (health alert), never a quiet zero.
export interface PaylocityConfig extends SourceConfig { slug: string; guid: string; allow_zero?: boolean }
const MARKER = "window.pageData = ";
const REQUIRED = ["JobId", "JobTitle", "LocationName", "Description"] as const;

export class ShapeError extends Error { override name = "ShapeError"; }
export const paylocityKey = (c: PaylocityConfig) => `paylocity:${c.slug}`;

interface PlJob { JobId: number; JobTitle: string; LocationName: string; Description: string; PublishedDate?: string; IsInternal?: boolean | string; IsRemote?: boolean }

export function parsePaylocityPage(html: string): PlJob[] {
  const i = html.indexOf(MARKER);
  if (i < 0) throw new ShapeError("Paylocity page has no window.pageData");
  // Find the end of the JSON object by brace matching (strings may contain braces).
  const start = i + MARKER.length;
  let depth = 0, inStr = false, esc = false, end = -1;
  for (let k = start; k < html.length; k++) {
    const ch = html[k]!;
    if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) { end = k + 1; break; }
  }
  if (end < 0) throw new ShapeError("pageData JSON not terminated");
  let data: { Jobs?: unknown };
  try { data = JSON.parse(html.slice(start, end)); } catch (e) { throw new ShapeError(`pageData is not valid JSON: ${(e as Error).message}`); }
  if (!Array.isArray(data.Jobs)) throw new ShapeError("pageData.Jobs missing or not a list");
  for (const j of data.Jobs as Record<string, unknown>[]) {
    const missing = REQUIRED.filter((k) => !(k in j));
    if (missing.length) throw new ShapeError(`Paylocity job missing fields ${missing.join(",")}`);
  }
  return data.Jobs as PlJob[];
}

export async function fetchPaylocity(c: PaylocityConfig, ctx: FetchContext): Promise<SourceResult> {
  const key = paylocityKey(c);
  const res = emptyResult(key, !!c.allow_zero);
  try {
    const jobs = parsePaylocityPage(await ctx.http.getText(`https://recruiting.paylocity.com/Recruiting/Jobs/All/${c.guid}`));
    res.scanned = jobs.length;
    res.postings = jobs.filter((j) => j.IsInternal !== true && j.IsInternal !== "True").map((j) => ({
      id: `${key}:${j.JobId}`, company: c.name, title: j.JobTitle.trim(),
      location: (j.IsRemote ? `${j.LocationName} (Remote)` : j.LocationName).trim() || null,
      url: `https://recruiting.paylocity.com/Recruiting/Jobs/Details/${j.JobId}`,   // built from the feed's JobId only
      posted: j.PublishedDate ?? null,
      description: truncate(htmlToText(j.Description)),
      viaAggregator: false, feedMeta: j.IsRemote ? { workplace: "Remote" } : ({} as Record<string, string>),
    }));
    res.openIds = res.postings.map((p) => p.id);
  } catch (e) {
    return { ...res, ok: false, error: `${(e as Error).name}: ${(e as Error).message}` };
  }
  return res;
}
