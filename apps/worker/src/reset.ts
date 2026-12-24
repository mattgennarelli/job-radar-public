import type pg from "pg";
import { localClock } from "@job-radar/core";

/**
 * Put a user back to "never emailed": every field the digest selection reads (delivered_at, last_shown_at, times_shown, digest_id/position,
 * the shown link + city) is cleared and their digest history removed. Sheet rows are left alone.
 * A 'skipped' digest row is written for the user's CURRENT local date so enabling delivery right after a reset never sends a catch-up for today;
 * the next local day sends the first real digest.
 */
export async function resetDelivery(pool: pg.Pool, email: string, now = new Date()) {
  const u = (await pool.query<{ id: string; timezone: string }>("select id, timezone from users where email=$1", [email])).rows[0];
  if (!u) throw new Error(`no user ${email}`);
  const c = await pool.connect();
  try {
    await c.query("begin");
    const m = await c.query("update matches set delivered_at=null, last_shown_at=null, times_shown=0, digest_id=null, digest_position=null, link_url=null, shown_location=null where user_id=$1 and (delivered_at is not null or last_shown_at is not null or times_shown > 0 or digest_id is not null or link_url is not null)", [u.id]);
    const d = await c.query("delete from digests where user_id=$1", [u.id]);
    await c.query("insert into digests (user_id, local_date, status, error) values ($1,$2,'skipped','delivery reset')", [u.id, localClock(now, u.timezone).date]);
    await c.query("commit");
    return { matchesReset: m.rowCount ?? 0, digestsRemoved: d.rowCount ?? 0, skippedDate: localClock(now, u.timezone).date };
  } catch (e) { await c.query("rollback"); throw e; } finally { c.release(); }
}
