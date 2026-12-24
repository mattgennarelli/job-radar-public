import { fetchSource, Http, type SourceConfig, type SourceType } from "@job-radar/core";
import type pg from "pg";

/** Re-fetch pruned descriptions on demand: one fetch per source, then the wanted postings' descriptions are written back (and un-pruned). */
export async function hydrateDescriptions(pool: pg.Pool, ids: string[], opts: { userAgent?: string; fetcher?: typeof fetchSource } = {}): Promise<number> {
  if (!ids.length) return 0;
  const rows = (await pool.query<{ id: string; source_id: number }>("select id, source_id from postings where id = any($1) and description is null and coalesce((feed_meta->>'pruned')::boolean,false)", [ids])).rows;
  const bySource = new Map<number, string[]>();
  for (const r of rows) bySource.set(r.source_id, [...(bySource.get(r.source_id) ?? []), r.id]);
  let filled = 0;
  for (const [sid, want] of bySource) {
    const s = (await pool.query<{ type: SourceType; config: SourceConfig }>("select type, config from sources where id=$1 and coalesce(disabled_reason,'') not like 'blocked%'", [sid])).rows[0];
    if (!s) continue;                      // blocked sources refuse us: never fetched
    try {
      // detail pages are fetched only for the postings we want text for: everything else in the source counts as "already have detail"
      const others = new Set((await pool.query<{ id: string }>("select id from postings where source_id=$1 and closed_at is null and id <> all($2)", [sid, want])).rows.map((r) => r.id));
      const res = await (opts.fetcher ?? fetchSource)(s.type, s.config, { http: new Http({ userAgent: opts.userAgent }), knownDetail: others });
      const wanted = new Set(want);
      for (const p of res.postings) if (wanted.has(p.id) && p.description) {
        await pool.query("update postings set description=$2, detail_cached_at=now(), feed_meta = feed_meta - 'pruned' where id=$1", [p.id, p.description]);
        filled++;
      }
    } catch { /* source unreachable: those postings stay pruned and are retried next time */ }
  }
  return filled;
}

/** Fill in the descriptions of rows whose text was pruned (rows are mutated); anything that can't be fetched stays null. */
export async function hydrateRows<T extends { id: string; description: string | null }>(pool: pg.Pool, rows: T[], opts: Parameters<typeof hydrateDescriptions>[2] = {}): Promise<number> {
  const need = rows.filter((r) => !r.description).map((r) => r.id);
  if (!need.length) return 0;
  const n = await hydrateDescriptions(pool, need, opts);
  if (n) {
    const got = new Map((await pool.query<{ id: string; description: string | null }>("select id, description from postings where id = any($1)", [need])).rows.map((r) => [r.id, r.description]));
    for (const r of rows) if (!r.description && got.get(r.id)) r.description = got.get(r.id)!;
  }
  return n;
}
