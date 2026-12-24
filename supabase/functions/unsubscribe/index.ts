// Supabase Edge Function: one-click unsubscribe. Deploy: supabase functions deploy unsubscribe --no-verify-jwt
// Secrets: UNSUBSCRIBE_SECRET (same value the worker signs links with). SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are injected.
// GET  ?u=<userId>&t=<sig>  -> pauses the user, shows a confirmation page (link click)
// POST ?u=<userId>&t=<sig>  -> same, for RFC 8058 one-click (List-Unsubscribe-Post)
import { createClient } from "jsr:@supabase/supabase-js@2";

const enc = new TextEncoder();
async function sig(secret: string, userId: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(userId)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}
const timingSafeEqual = (a: string, b: string) => a.length === b.length && [...a].reduce((x, c, i) => x | (c.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;
const page = (msg: string, status = 200) => new Response(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:-apple-system,Arial,sans-serif;max-width:480px;margin:15vh auto;padding:0 16px"><h2>${msg}</h2></body>`, { status, headers: { "content-type": "text/html; charset=utf-8" } });

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const u = url.searchParams.get("u") ?? "", t = url.searchParams.get("t") ?? "";
  const secret = Deno.env.get("UNSUBSCRIBE_SECRET");
  if (!secret || !/^[0-9a-f-]{36}$/i.test(u) || !timingSafeEqual(t, await sig(secret, u))) return page("This unsubscribe link is not valid.", 400);
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { error } = await db.from("users").update({ status: "paused" }).eq("id", u);
  if (error) return page("Something went wrong. Please reply to any digest and we will remove you.", 500);
  return req.method === "POST" ? new Response("ok") : page("You are unsubscribed. No more Job Radar emails will be sent.");
});
