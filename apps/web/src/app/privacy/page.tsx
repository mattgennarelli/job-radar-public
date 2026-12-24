import type { Metadata } from "next";

export const metadata: Metadata = { title: "Job Radar privacy" };

export default function Privacy() {
  return (
    <main>
      <h1>Job Radar privacy</h1>
      <p><b>What we keep.</b> Your email, resume text, job preferences, the matches we send you, and the status and notes you add in the web app or your tracker sheet.</p>
      <p><b>Why.</b> To find public job postings that fit you, send you a daily digest, and keep your tracker current. Nothing else.</p>
      <p><b>Who processes it.</b> Your resume text and each job posting are sent to Anthropic&apos;s API to check fit. The database is hosted on Supabase, the website on Vercel, email goes out through our mail provider, and if you have a Google Sheet tracker, it is shared with you. We do not sell your data or share it with advertisers or other users.</p>
      <p><b>Your control.</b> The unsubscribe link in every email stops all mail immediately. Reply to any digest and we delete your resume, preferences, matches and any sheet content.</p>
    </main>
  );
}
