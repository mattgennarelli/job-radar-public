import { SubmitButton } from "@/components/SubmitButton";
import { requestLink } from "./actions";

export default async function Login({ searchParams }: { searchParams: Promise<{ sent?: string; error?: string }> }) {
  const { sent, error } = await searchParams;
  return (
    <main className="narrow">
      <h1>Job Radar</h1>
      <p className="muted">Your job matches, checked against your resume. Invite only.</p>
      {sent ? (
        <div className="panel" role="status"><h2>Check your email</h2><p>If that address has been invited, a sign-in link is on its way. It works once and expires in an hour. Nothing after a few minutes? Look in spam, or ask again below.</p></div>
      ) : null}
      {error === "link" ? <p className="problem" role="alert">That link has expired or was already used. Ask for a new one below.</p> : null}
      <form action={requestLink} className="stack" style={{ marginTop: "var(--s4)" }}>
        <label htmlFor="email">Email</label>
        <input id="email" name="email" type="email" autoComplete="email" required aria-invalid={error === "email" || undefined} aria-describedby={error === "email" ? "email-problem" : undefined} />
        {error === "email" ? <p id="email-problem" className="problem" role="alert">That doesn&apos;t look like an email address. Check it and try again.</p> : null}
        <SubmitButton pendingText="Sending…">Email me a sign-in link</SubmitButton>
      </form>
    </main>
  );
}
