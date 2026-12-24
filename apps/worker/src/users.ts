import { CriteriaConfig, ParsedProfile } from "@job-radar/core";
import type pg from "pg";

/**
 * Seed a user from files. LOCAL/DEV ONLY: inserts into the local auth.users stub so the FK holds.
 * On Supabase, users come from Auth sign-up; this path is for scripted onboarding of the first users.
 */
/** Create (or find) a Supabase Auth user via the admin API; returns the auth user id. */
export async function supabaseAuthUserId(url: string, serviceKey: string, email: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  // New-format secret keys (sb_secret_…) are not JWTs: send them only in `apikey`. Legacy service_role JWTs also go in Authorization.
  const h: Record<string, string> = { apikey: serviceKey, "Content-Type": "application/json", ...(serviceKey.startsWith("sb_") ? {} : { Authorization: `Bearer ${serviceKey}` }) };
  const res = await fetchImpl(`${url}/auth/v1/admin/users`, { method: "POST", headers: h, body: JSON.stringify({ email, email_confirm: true }) });
  if (res.ok) return ((await res.json()) as { id: string }).id;
  const list = await fetchImpl(`${url}/auth/v1/admin/users?per_page=1000`, { headers: h });
  const found = ((await list.json()) as { users?: { id: string; email: string }[] }).users?.find((x) => x.email?.toLowerCase() === email.toLowerCase());
  if (!found) throw new Error(`could not create or find auth user ${email}: HTTP ${res.status}`);
  return found.id;
}

export async function seedUser(pool: pg.Pool, u: { email: string; timezone: string; plan: "free" | "paid"; resumeText: string; parsedProfile: unknown; criteria: unknown; /** hosted Supabase: id of the Auth user (the local auth stub is then not touched) */ authId?: string; sheetId?: string; status?: "active" | "paused"; /** operator / known friend: no unsubscribe link or privacy note, never held for a missing https unsubscribe */ trusted?: boolean }): Promise<string> {
  const criteria = CriteriaConfig.parse(u.criteria);                    // refuse anything that isn't valid (e.g. unresolved CONFIRM)
  const parsed = ParsedProfile.parse(u.parsedProfile);
  const existing = await pool.query<{ id: string }>("select id from users where email = $1", [u.email]);
  const id = existing.rows[0]?.id ?? u.authId ?? (await pool.query<{ id: string }>("select gen_random_uuid() id")).rows[0]!.id;
  if (!existing.rowCount) {
    if (!u.authId) await pool.query("insert into auth.users (id, email) values ($1,$2) on conflict do nothing", [id, u.email]);
    await pool.query("insert into users (id, email, timezone, plan, status) values ($1,$2,$3,$4,$5)", [id, u.email, u.timezone, u.plan, u.status ?? "active"]);
  } else {
    await pool.query("update users set timezone=$2, plan=$3, status=coalesce($4, status) where id=$1", [id, u.timezone, u.plan, u.status ?? null]);
  }
  if (u.sheetId) await pool.query("update users set sheet_id=$2 where id=$1", [id, u.sheetId]);
  if (u.trusted != null) await pool.query("update users set trusted_recipient=$2 where id=$1", [id, u.trusted]);
  await pool.query(
    `insert into profiles (user_id, resume_text, parsed_profile) values ($1,$2,$3)
     on conflict (user_id) do update set resume_text = excluded.resume_text, parsed_profile = excluded.parsed_profile`, [id, u.resumeText, parsed]);
  await pool.query(
    `insert into criteria (user_id, config) values ($1,$2)
     on conflict (user_id) do update set config = excluded.config`, [id, criteria]);
  return id;
}
