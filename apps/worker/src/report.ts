import type pg from "pg";
import type { SheetsApi } from "./sheet.js";

/** What happened in the last N hours: stage outcomes, model cost, delivery, database size, tracker rows. */
export async function buildReport(pool: pg.Pool, o: { sinceHours?: number; sheets?: SheetsApi | null } = {}) {
  const h = o.sinceHours ?? 30;
  const since = `now() - interval '${Math.round(h)} hours'`;
  const q = async <T extends object>(sql: string, params: unknown[] = []) => (await pool.query<T>(sql, params)).rows;

  const ingest = (await q<{ ok: number; failed: number; zero: number; inserted: number; closed: number }>(`
    select count(*) filter (where error is null)::int ok, count(*) filter (where error is not null and not coalesce((stats->>'zeroRun')::boolean,false))::int failed,
           count(*) filter (where coalesce((stats->>'zeroRun')::boolean,false))::int zero,
           coalesce(sum((stats->>'inserted')::int),0)::int inserted, coalesce(sum((stats->>'closed')::int),0)::int closed
      from runs where stage='ingest' and started_at > ${since}`))[0]!;
  const failedSources = await q<{ source: string; error: string }>(`select s.name source, left(r.error,120) error from runs r join sources s on s.id=r.source_id where r.stage='ingest' and r.error is not null and r.started_at > ${since} order by 1`);
  const extract = await q<{ status: string | null; attempted: number; extracted: number; failed: number; cost: number; skipped: unknown }>(`
    select stats->>'status' status, coalesce(calls,0) attempted, coalesce((stats->>'extracted')::int,0) extracted, coalesce((stats->>'failed')::int,0) failed,
           coalesce((stats->>'costUsd')::float,0) cost, stats->'skippedByPrefilter' skipped from runs where stage='extract' and started_at > ${since} and coalesce(stats->>'kind','') <> 'seniority_reclass' order by id`);
  const match = await q<{ email: string; verified_now: number; stored: number; failed: number; cost: number }>(`
    select u.email, coalesce((r.stats->'funnel'->>'verified_now')::int,0) verified_now, coalesce((r.stats->'funnel'->>'stored')::int,0) stored,
           coalesce((r.stats->'funnel'->>'verify_failed')::int,0) failed, coalesce((r.stats->'tokens_and_cost'->>'cost_usd')::float,0) cost
      from runs r join users u on u.id=r.user_id where r.stage='match' and r.started_at > ${since} order by r.id`);
  const digests = await q<{ email: string; local_date: string; status: string; new_count: number; still_open_count: number; error: string | null }>(`
    select u.email, d.local_date::text, d.status, d.new_count, d.still_open_count, left(d.error,120) error from digests d join users u on u.id=d.user_id where d.created_at > ${since} order by d.id`);
  const size = (await q<{ db: string; postings: string; extracts: string }>("select pg_size_pretty(pg_database_size(current_database())) db, pg_size_pretty(pg_total_relation_size('postings')) postings, pg_size_pretty(pg_total_relation_size('posting_extracts')) extracts"))[0]!;
  const cost = { extract: extract.reduce((a, e) => a + e.cost, 0), match: match.reduce((a, m) => a + m.cost, 0) };

  let sheetRows: Record<string, number | string> = {};
  if (o.sheets) {
    for (const u of await q<{ email: string; sheet_id: string }>("select email, sheet_id from users where sheet_id is not null")) {
      try { sheetRows[u.email] = (await o.sheets.getValues(u.sheet_id, "Jobs!N2:N")).filter((r) => r[0]).length; } catch (e) { sheetRows[u.email] = `error: ${(e as Error).message.slice(0, 80)}`; }
    }
  }
  return { windowHours: h, stages: { ingest: { ...ingest, failedSources }, extract, match, deliver: digests }, costUsd: { ...cost, total: Number((cost.extract + cost.match).toFixed(4)) }, database: size, sheetRows };
}
