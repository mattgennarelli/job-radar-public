/** Profile and criteria are written through database functions that only accept a payload this server signed (see migration 0024). */
import "server-only";
import { createHmac } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

export type WriteResult = { ok: true } | { ok: false; error: string };

export function explain(message: string): string {
  if (message.includes("quota_exceeded")) return "You've used today's limit for this. It resets at midnight Eastern.";
  if (message.includes("stale_version")) return "This changed since you opened the page. Reload and try again.";
  if (message.includes("violates foreign key")) return "Your account isn't fully set up yet. Ask whoever invited you.";
  return "Couldn't save. Try again.";
}

export async function signedRpc(db: SupabaseClient, userId: string, fn: "web_save_profile" | "web_save_criteria" | "web_record_spend", body: Record<string, unknown>): Promise<WriteResult> {
  const secret = process.env.WEB_WRITE_SECRET;
  if (!secret) throw new Error("WEB_WRITE_SECRET is not set");
  const payload = JSON.stringify({ ...body, uid: userId, exp: Math.floor(Date.now() / 1000) + 60 });
  const { error } = await db.rpc(fn, { p_payload: payload, p_signature: createHmac("sha256", secret).update(payload).digest("hex") });
  if (!error) return { ok: true };
  console.error(`${fn} failed: ${error.code} ${error.message}`.slice(0, 500));
  return { ok: false, error: explain(error.message) };
}
