import type { Http } from "./http.js";

/** Everything a fetcher knows about a posting. `url` comes from the feed (or is built from feed ids) — never from a model. */
export interface RawPosting {
  id: string;                          // "source_key:native_id"
  company: string;
  title: string;
  location: string | null;             // null = unknown (decide on extracted facts, never drop here)
  url: string;
  posted: string | null;
  description: string | null;          // null = detail not fetched (already cached in DB)
  viaAggregator: boolean;
  feedMeta: Record<string, string | number | boolean | null>;   // e.g. pay_text, employment_type, workplace
}

export interface SourceResult {
  key: string;
  ok: boolean;
  error?: string;
  scanned: number;                     // postings the source listed
  postings: RawPosting[];
  /** Complete set of currently open ids, or null when it cannot be trusted (failed, truncated, or aggregator). Never close on null. */
  openIds: string[] | null;
  allowZero: boolean;
  /** postings left unstored because their detail page still failed after the retry passes */
  detailFailed?: number;
  warnings: string[];                  // per-posting problems that did not fail the source
}

export interface FetchContext {
  http: Http;
  /** Posting ids whose detail is already cached — don't re-fetch their detail. */
  knownDetail: ReadonlySet<string>;
  /** Incremental run (paged, newest-first boards): stop paging at the first page whose postings are all known. Such a run never closes anything (openIds must be null). */
  incremental?: boolean;
  /** Every posting id this source has stored, open or closed: what "known" means for incremental paging. */
  knownIds?: ReadonlySet<string>;
  /** pause before each extra pass over detail pages that failed */
  detailRetryPauseMs?: number;
  /** the run's date, for sources that rotate their calls across days (default: now) */
  now?: Date;
}

/** Source types whose listing is paged and date-sortable: these run incrementally between weekly full sweeps. */
export const PAGED_TYPES: ReadonlySet<string> = new Set(["workday", "oracle", "phenom", "successfactors"]);

/** Incremental stop test: true when the page is non-empty and every id on it is already stored (or out of the source's scope). */
export function pageAllKnown(ctx: Pick<FetchContext, "incremental" | "knownIds">, ids: (string | null)[]): boolean {
  return !!ctx.incremental && ids.length > 0 && ids.every((id) => id == null || !!ctx.knownIds?.has(id));
}

export type SourceType = "workday" | "greenhouse" | "lever" | "ashby" | "paylocity" | "phenom" | "successfactors" | "oracle" | "adzuna";
export interface SourceConfig { name: string; [k: string]: unknown }

export function emptyResult(key: string, allowZero = false): SourceResult {
  return { key, ok: true, scanned: 0, postings: [], openIds: null, allowZero, warnings: [] };
}
