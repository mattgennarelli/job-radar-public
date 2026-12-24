import { dedupeKey, fetchSource, Http, HostGate, locationsOverlap, matchKey, PAGED_TYPES, parseSources, type FetchContext, type SourceConfig, type SourceResult, type SourceType, type SourceSeed } from "@job-radar/core";
import type pg from "pg";
import { withTx } from "./db.js";

export interface SourceRow { id: number; name: string; type: SourceType; config: SourceConfig; consecutive_zero_runs: number; enabled: boolean; last_full_sweep_at?: Date | null }
export type Fetcher = (row: SourceRow, ctx: FetchContext) => Promise<SourceResult>;

export interface IngestStats {
  source: string; ok: boolean; error?: string; zeroRun: boolean;
  scanned: number; inserted: number; seenAgain: number; closed: number; aggregatorDupes: number; warnings: string[];
  /** "full" (complete listing, may close postings) or "incremental" (newest-first pages until one is all known; closes nothing) */
  mode?: "full" | "incremental"; requests?: number; throttled?: number; ms?: number; detailFailed?: number;
}

/** Paged boards sweep fully on Sunday (America/New_York), when they have never had a full sweep, or after two missed Sundays (last successful full-mode sweep 14+ days ago). A capped / incomplete full sweep still counts as the week's sweep; it just closes nothing. */
export const FULL_SWEEP_CATCHUP_DAYS = 14;
export function wantsFullSweep(row: Pick<SourceRow, "type" | "last_full_sweep_at">, now: Date, force?: boolean): boolean {
  if (force || !PAGED_TYPES.has(row.type)) return true;
  const dow = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" }).format(now);
  if (dow === "Sun") return true;
  return !row.last_full_sweep_at || now.getTime() - new Date(row.last_full_sweep_at).getTime() > FULL_SWEEP_CATCHUP_DAYS * 86_400_000;
}

export interface IngestOpts { /** shared per-host throttle (set by runIngest) */ gate?: HostGate; /** pause before the one retry pass over sources that were rate limited (ms; default 60000) */ rateLimitRetryMs?: number; /** sleep used for that pause (tests) */ sleep?: (ms: number) => Promise<void>; dryRun?: boolean; fetcher?: Fetcher; userAgent?: string; delayMs?: number; concurrency?: number; /** false = this posting can't match anyone (pre-extract filter): don't store its description */ keepDescription?: (p: { title: string; location: string | null; company: string }) => boolean; adzuna?: { appId: string; appKey: string }; only?: string[]; /** clock for the full-sweep day (tests) */ now?: Date; /** force a full sweep of every source (closures) */ fullSweep?: boolean }

const ADZUNA_MAX_AGE_DAYS = 21;

/** An open ATS-direct posting that is the same job as an aggregator listing. */
async function directTwin(c: pg.Pool | pg.PoolClient, mkey: string, location: string | null): Promise<boolean> {
  // a switched-off source's old postings don't count: the aggregator copy takes their place
  const r = await c.query<{ location: string | null }>("select p.location from postings p join sources s on s.id = p.source_id where p.match_key = $1 and not p.via_aggregator and p.closed_at is null and s.enabled", [mkey]);
  return r.rows.some((b) => locationsOverlap(location, b.location));
}

/** A new ATS-direct posting supersedes its aggregator copies. */
async function closeAggregatorTwins(c: pg.Pool | pg.PoolClient, mkey: string, location: string | null): Promise<number> {
  const r = await c.query<{ id: string; location: string | null }>("select id, location from postings where match_key = $1 and via_aggregator and closed_at is null", [mkey]);
  const ids = r.rows.filter((a) => locationsOverlap(a.location, location)).map((a) => a.id);
  if (ids.length) await c.query("update postings set closed_at = now() where id = any($1::text[])", [ids]);
  return ids.length;
}

/** One-off/maintenance: fill match_key for rows that predate it, then close aggregator copies that have an ATS twin. */
export async function reconcileAggregators(pool: pg.Pool): Promise<{ backfilled: number; closed: number }> {
  const rows = (await pool.query<{ id: string; company: string; title: string }>("select id, company, title from postings where match_key is null")).rows;
  for (const r of rows) await pool.query("update postings set match_key = $2 where id = $1", [r.id, matchKey(r.company, r.title)]);
  const agg = (await pool.query<{ id: string; location: string | null; match_key: string }>("select id, location, match_key from postings where via_aggregator and closed_at is null")).rows;
  let closed = 0;
  for (const a of agg) if (await directTwin(pool, a.match_key, a.location)) { await pool.query("update postings set closed_at = now() where id = $1", [a.id]); closed++; }
  return { backfilled: rows.length, closed };
}

export async function seedSources(pool: pg.Pool, seeds: SourceSeed[]): Promise<number> {
  for (const s of seeds) {
    await pool.query(
      `insert into sources (name, type, config, tags, enabled) values ($1,$2,$3,$4,coalesce($5, true))
       on conflict (name) do update set type = excluded.type, config = excluded.config, tags = excluded.tags,
         -- a source no longer marked blocked comes back on
         enabled = coalesce($5, case when sources.disabled_reason like 'blocked%' then true else sources.enabled end)`,
      [s.key, s.type, s.config, s.tags, s.enabled ?? null],
    );
    await pool.query(s.blocked
      ? "update sources set disabled_reason = 'blocked: vendor refuses our runners', disabled_at = coalesce(disabled_at, now()) where name = $1"
      : "update sources set disabled_reason = null, disabled_at = null where name = $1 and disabled_reason like 'blocked%'", [s.key]);
  }
  return seeds.length;
}

/** `overrides`: "type:slug" -> display name taken from the employer's own board (data/company_names.yaml); wins over the yaml's generated name. */
export const seedFromYaml = (pool: pg.Pool, yamlText: string, overrides: Record<string, string> = {}) =>
  seedSources(pool, parseSources(yamlText).map((x) => (overrides[x.key] ? { ...x, config: { ...x.config, name: overrides[x.key] } as typeof x.config } : x)));

/**
 * Ingest one source. Invariants:
 *  - a failed or zero-result fetch never closes anything (health counter only);
 *  - closing needs a complete open set (fetcher returns openIds=null when it can't vouch for one);
 *  - existing postings only get last_seen / closed_at / late description touched — never url/title;
 *  - aggregator copies never shadow an ATS-direct posting with the same dedupe key.
 */
export async function ingestSource(pool: pg.Pool, row: SourceRow, opts: IngestOpts = {}): Promise<IngestStats> {
  const stats: IngestStats = { source: row.name, ok: true, zeroRun: false, scanned: 0, inserted: 0, seenAgain: 0, closed: 0, aggregatorDupes: 0, warnings: [] };
  const dry = !!opts.dryRun;

  const t0 = Date.now();
  const stored = (await pool.query<{ id: string; d: boolean }>("select id, detail_cached_at is not null d from postings where source_id = $1", [row.id])).rows;
  const known = new Set(stored.filter((r) => r.d).map((r) => r.id));
  const incremental = !wantsFullSweep(row, opts.now ?? new Date(), opts.fullSweep);
  stats.mode = incremental ? "incremental" : "full";
  // Adzuna is metered (paid allowance): never retry, so every HTTP attempt is one counted call.
  const http = new Http({ userAgent: opts.userAgent, delayMs: opts.delayMs, retries: row.type === "adzuna" ? 0 : undefined, gate: opts.gate });
  const fetcher: Fetcher = opts.fetcher ?? ((r, ctx) => fetchSource(r.type, r.config, ctx, opts.adzuna));

  let res: SourceResult;
  try {
    res = await fetcher(row, { http, knownDetail: known, incremental, knownIds: incremental ? new Set(stored.map((r) => r.id)) : undefined, now: opts.now });
    if (incremental) res = { ...res, openIds: null };                          // belt and braces: an incremental listing never closes anything
  } catch (e) {
    res = { key: row.name, ok: false, error: `${(e as Error).name}: ${(e as Error).message}`, scanned: 0, postings: [], openIds: null, allowZero: false, warnings: [] };
  }
  stats.scanned = res.scanned;
  stats.warnings = res.warnings;
  Object.assign(stats, { requests: http.counts.requests, throttled: http.counts.throttled, ms: Date.now() - t0, detailFailed: res.detailFailed ?? 0 });

  const zero = res.ok && res.scanned === 0;
  if (!res.ok || (zero && !res.allowZero)) {
    stats.ok = res.ok;
    stats.zeroRun = zero;
    stats.error = res.error ?? "zero postings";
    if (!dry) {
      const is404 = /HTTP 404\b/.test(stats.error);
      // a 429 is the vendor throttling us, not the source being dead: it never counts toward a failing streak (and closes nothing: we returned before the close step)
      const rateLimited = /HTTP 429\b/.test(stats.error);
      await pool.query(
        `update sources set consecutive_zero_runs = consecutive_zero_runs + case when $4 then 0 else 1 end, last_error = $2,
           consecutive_404s = case when $3 then consecutive_404s + 1 else 0 end,
           enabled = case when $3 and consecutive_404s + 1 >= ${AUTO_DISABLE_404S} then false else enabled end,
           disabled_at = case when $3 and consecutive_404s + 1 >= ${AUTO_DISABLE_404S} and enabled then now() else disabled_at end,
           disabled_reason = case when $3 and consecutive_404s + 1 >= ${AUTO_DISABLE_404S} and enabled then '404 x${AUTO_DISABLE_404S}' else disabled_reason end
         where id = $1`, [row.id, stats.error, is404, rateLimited]);
      await recordRun(pool, row, stats, res);
    }
    return stats;                                         // nothing written to postings, nothing closed
  }

  if (dry) {                                              // count what a real run would do, by reading only
    const have = new Set(stored.map((r) => r.id));
    for (const p of res.postings) {
      if (have.has(p.id)) stats.seenAgain++;
      else if (p.viaAggregator && (await directTwin(pool, matchKey(p.company, p.title), p.location))) stats.aggregatorDupes++;
      else stats.inserted++;
    }
    if (res.openIds !== null) stats.closed = Number((await pool.query<{ n: string }>("select count(*) n from postings where source_id = $1 and closed_at is null and not (id = any($2::text[]))", [row.id, res.openIds])).rows[0]!.n);
    return stats;
  }

  await withTx(pool, async (c) => {
    for (const p of res.postings) {
      const key = dedupeKey(p.company, p.title, p.location);
      const mkey = matchKey(p.company, p.title);
      if (p.viaAggregator) {
        const exists = await c.query("select 1 from postings where id = $1", [p.id]);
        if (!exists.rowCount && (await directTwin(c, mkey, p.location))) { stats.aggregatorDupes++; continue; }
      }
      const keep = !opts.keepDescription || opts.keepDescription({ title: p.title, location: p.location, company: p.company });
      const r = await c.query<{ inserted: boolean }>(
        `insert into postings (id, source_id, company, title, location, url, description, detail_cached_at, posted, via_aggregator, feed_meta, dedupe_key, match_key, first_seen)
         values ($1,$2,$3,$4,$5,$6,$7, case when $7::text is null then null else now() end, $8,$9,$10,$11,$12,
           -- a repost (same source, same company/title/location as a posting that has since closed) keeps the original first-seen date so it doesn't look fresh
           coalesce((select min(o.first_seen) from postings o where o.dedupe_key = $11 and o.id <> $1 and o.source_id = $2 and o.closed_at is not null), now()))
         on conflict (id) do update set
           last_seen = now(),
           closed_at = null,
           description = case when coalesce((postings.feed_meta->>'pruned')::boolean, false) then postings.description else coalesce(postings.description, excluded.description) end,
           detail_cached_at = coalesce(postings.detail_cached_at, excluded.detail_cached_at),
           feed_meta = case when postings.description is null and not coalesce((postings.feed_meta->>'pruned')::boolean, false) then excluded.feed_meta else postings.feed_meta end
         returning (xmax = 0) as inserted`,
        [p.id, row.id, p.company, p.title, p.location, p.url, keep ? p.description : null, p.posted, p.viaAggregator, keep ? p.feedMeta : { ...p.feedMeta, pruned: true }, key, mkey],
      );
      if (r.rows[0]!.inserted) {
        stats.inserted++;
        if (!p.viaAggregator) await closeAggregatorTwins(c, mkey, p.location);
      } else stats.seenAgain++;
    }

    if (res.openIds !== null) {
      const r = await c.query("update postings set closed_at = now() where source_id = $1 and closed_at is null and not (id = any($2::text[]))", [row.id, res.openIds]);
      stats.closed = r.rowCount ?? 0;
    } else if (row.type === "adzuna") {
      const r = await c.query(`update postings set closed_at = now() where source_id = $1 and closed_at is null and last_seen < now() - interval '${ADZUNA_MAX_AGE_DAYS} days'`, [row.id]);
      stats.closed = r.rowCount ?? 0;
    }

    await c.query("update sources set consecutive_zero_runs = 0, consecutive_404s = 0, last_error = null, last_ok_at = now(), last_full_sweep_at = case when $3 then null when $2 then now() else last_full_sweep_at end where id = $1", [row.id, !incremental, (res.detailFailed ?? 0) > 0]);
  });

  await recordRun(pool, row, stats, res);
  return stats;
}

async function recordRun(pool: pg.Pool, row: SourceRow, stats: IngestStats, res: SourceResult) {
  await pool.query(
    "insert into runs (stage, source_id, stats, error, finished_at) values ('ingest', $1, $2, $3, now())",
    [row.id, { ...stats, warnings: stats.warnings.slice(0, 20), openSetComplete: res.openIds !== null }, stats.ok && !stats.zeroRun ? null : stats.error],
  );
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]!); }
  }));
  return out;
}

export const AUTO_DISABLE_404S = 5;

/** Weekly re-probe of sources auto-disabled for 404s: re-enable the ones that answer with postings again. Returns what changed. */
export async function reprobeDisabled(pool: pg.Pool, opts: IngestOpts = {}): Promise<{ source: string; reenabled: boolean }[]> {
  const rows = (await pool.query<SourceRow>("select id, name, type, config, consecutive_zero_runs, enabled from sources where not enabled and disabled_at is not null and disabled_reason like '404%' and (last_probe_at is null or last_probe_at < now() - interval '7 days') order by id")).rows;
  const out: { source: string; reenabled: boolean }[] = [];
  for (const r of rows) {
    const http = new Http({ userAgent: opts.userAgent, delayMs: opts.delayMs });
    const fetcher: Fetcher = opts.fetcher ?? ((x, ctx) => fetchSource(x.type, x.config, ctx, opts.adzuna));
    let ok = false;
    try { const res = await fetcher(r, { http, knownDetail: new Set() }); ok = res.ok && res.scanned > 0; } catch { ok = false; }
    await pool.query(ok
      ? "update sources set enabled = true, consecutive_404s = 0, consecutive_zero_runs = 0, last_error = null, disabled_at = null, disabled_reason = null, last_probe_at = now() where id = $1"
      : "update sources set last_probe_at = now() where id = $1", [r.id]);
    out.push({ source: r.name, reenabled: ok });
  }
  return out;
}

/** Run summary: sources by mode, failures, HTTP requests / throttled responses, and wall time per source summed. */
export function ingestTotals(stats: IngestStats[]) {
  const sum = (k: "requests" | "throttled" | "ms" | "detailFailed") => stats.reduce((a, x) => a + (x[k] ?? 0), 0);
  return { sources: stats.length, full: stats.filter((x) => x.mode === "full").length, incremental: stats.filter((x) => x.mode === "incremental").length, failed: stats.filter((x) => !x.ok).length, failed429: stats.filter((x) => !x.ok && /HTTP 429/.test(x.error ?? "")).length, inserted: stats.reduce((a, x) => a + x.inserted, 0), closed: stats.reduce((a, x) => a + x.closed, 0), requests: sum("requests"), throttled: sum("throttled"), throttledPct: sum("requests") ? Math.round((100 * sum("throttled")) / sum("requests")) : 0, detailFailed: sum("detailFailed"), sourceSeconds: Math.round(sum("ms") / 1000) };
}

/** Every enabled source once. Failures are isolated per source. */
export async function runIngest(pool: pg.Pool, opts: IngestOpts = {}): Promise<IngestStats[]> {
  if (!opts.dryRun && !opts.only?.length) await reprobeDisabled(pool, opts).catch((e) => console.error("reprobeDisabled failed:", (e as Error).message));
  const rows = (await pool.query<SourceRow>("select id, name, type, config, consecutive_zero_runs, enabled, last_full_sweep_at from sources where enabled order by id")).rows
    .filter((r) => (!opts.only?.length || opts.only.includes(r.name)));
  // a dry run also leaves the metered aggregator alone: every call to it counts against the paid allowance
  const usable = rows.filter((r) => r.type !== "adzuna" || (opts.fetcher || (opts.adzuna && !opts.dryRun)));
  const gate = opts.gate ?? new HostGate();             // one throttle for the whole run: per-host serial, vendor-wide cooldown on 429
  const o = { ...opts, gate };
  const one = (r: SourceRow) => ingestSource(pool, r, o).catch((e): IngestStats => ({
    source: r.name, ok: false, error: `${(e as Error).name}: ${(e as Error).message}`, zeroRun: false,
    scanned: 0, inserted: 0, seenAgain: 0, closed: 0, aggregatorDupes: 0, warnings: [],
  }));
  const stats = await mapLimit(usable, opts.concurrency ?? 5, one);
  // sources the vendor rate-limited (or a dropped connection, e.g. the Mac slept) get ONE more pass, sequentially, after the throttle has cooled
  const limited = stats.map((s, i) => (!s.ok && /HTTP 429\b|ECONNRESET|ETIMEDOUT|ENOTFOUND|Connection terminated/.test(s.error ?? "") ? i : -1)).filter((i) => i >= 0);
  if (limited.length) {
    await (opts.sleep ?? ((ms) => new Promise<void>((res) => setTimeout(res, ms))))(opts.rateLimitRetryMs ?? 60_000);
    for (const i of limited) stats[i] = await one(usable[i]!);
  }
  return stats;
}
