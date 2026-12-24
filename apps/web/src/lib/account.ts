import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

export type Account = "ok" | "member" | "full" | "none";

/** Turns a pending invite for the signed-in (proven) address into their account. A no-op for existing users. */
export async function redeemInvite(db: SupabaseClient, timezone = ""): Promise<Account> {
  const { data, error } = await db.rpc("web_redeem_invite", { p_timezone: timezone });
  if (error) throw new Error("could not set up your account");
  return data as Account;
}

/** Has this user got what matching needs? */
export async function setup(db: SupabaseClient): Promise<{ profile: boolean; criteria: boolean }> {
  const [p, c] = await Promise.all([db.from("profiles").select("version").maybeSingle(), db.from("criteria").select("version").maybeSingle()]);
  if (p.error || c.error) throw new Error("could not load your account");
  return { profile: !!p.data, criteria: !!c.data };
}

/** Ask for first matches. The database ignores it unless onboarding is complete and there has never been a match. */
export async function queueFirstMatches(db: SupabaseClient): Promise<void> {
  const { error } = await db.rpc("web_queue_first_matches");
  if (error) console.warn(`first matches not queued: ${error.code}`);      // the daily run still covers them
}
