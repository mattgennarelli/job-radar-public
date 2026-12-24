// Supabase Edge Function: the privacy page linked from every digest. Deploy: supabase functions deploy privacy --no-verify-jwt
const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Job Radar privacy</title>
<body style="font-family:-apple-system,Arial,sans-serif;max-width:560px;margin:8vh auto;padding:0 16px;line-height:1.5;color:#111">
<h2>Job Radar privacy</h2>
<p><b>What we keep.</b> Your email, resume text, job preferences, the matches we send you, and the status and notes you add in the web app or your tracker sheet.</p>
<p><b>Why.</b> To find public job postings that fit you, send you a daily digest, and keep your tracker current. Nothing else.</p>
<p><b>Who processes it.</b> Your resume text and each job posting are sent to Anthropic's API to check fit. The database is hosted on Supabase, email goes out through our mail provider, and if you have a Google Sheet tracker, it is shared with you. We do not sell your data or share it with advertisers or other users.</p>
<p><b>Your control.</b> The unsubscribe link in every email stops all mail immediately. Reply to any digest and we delete your resume, preferences, matches and any sheet content.</p>
</body>`;
Deno.serve(() => new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" } }));
