// Supabase Edge Function: the privacy link in every digest. Deploy: supabase functions deploy privacy --no-verify-jwt
// Supabase serves HTML from functions as plain text, so the page itself lives in the web app. Secret: SITE_URL.
Deno.serve(() => {
  const site = Deno.env.get("SITE_URL");
  return site ? Response.redirect(new URL("/privacy", site), 302) : new Response("Job Radar privacy: reply to any digest and we will send it to you.", { headers: { "content-type": "text/plain; charset=utf-8" } });
});
