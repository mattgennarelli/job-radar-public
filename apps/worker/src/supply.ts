import type pg from "pg";

export interface SupplyReport { email: string; pool: { category: string; eligible: number; delivered: number; undelivered: number }[]; perDay: { day: string; new_eligible: number }[]; total: number }

/**
 * SQL only: how much a user's digest has to draw from. "Eligible" = an open posting with a stored verification that passed the user's filters (matches.filter_pass),
 * in one of their categories, with category_fit not "none", and a status the digest can show (New / Interested). Postings per day are counted on the day first seen.
 */
export async function supplyReport(pool: pg.Pool, email: string, days = 14): Promise<SupplyReport> {
  const base = `from matches m join postings p on p.id = m.posting_id join users u on u.id = m.user_id
    where u.email = $1 and m.filter_pass and p.closed_at is null and m.dismissed_at is null and m.status in ('new','interested')
      and m.verify_result is not null and m.verify_result->>'category' <> 'other' and coalesce(m.verify_result->>'category_fit', 'core') <> 'none'`;
  const cat = (await pool.query<{ category: string; eligible: number; delivered: number }>(
    `select m.verify_result->>'category' category, count(*)::int eligible, count(*) filter (where m.delivered_at is not null)::int delivered ${base} group by 1 order by 2 desc`, [email])).rows;
  const perDay = (await pool.query<{ day: string; new_eligible: number }>(
    `select to_char(g.d, 'YYYY-MM-DD') as day, coalesce(c.n, 0)::int new_eligible
       from generate_series((now() at time zone 'utc')::date - ($2::int - 1), (now() at time zone 'utc')::date, interval '1 day') g(d)
       left join (select (p.first_seen at time zone 'utc')::date d, count(*) n ${base} group by 1) c on c.d = g.d::date order by g.d`, [email, days])).rows;
  return { email, pool: cat.map((r) => ({ ...r, undelivered: r.eligible - r.delivered })), perDay, total: cat.reduce((a, r) => a + r.eligible, 0) };
}
