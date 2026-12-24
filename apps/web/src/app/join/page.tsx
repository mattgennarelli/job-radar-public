import Link from "next/link";
import { SubmitButton } from "@/components/SubmitButton";
import { anonClient } from "@/lib/supabase";
import { join } from "./actions";

export default async function Join({ searchParams }: { searchParams: Promise<{ code?: string; sent?: string; error?: string }> }) {
  const { code = "", sent, error } = await searchParams;
  const check = code ? await anonClient().rpc("web_invite_check", { p_code: code }) : null;
  if (check?.error) throw new Error("could not check the invite");
  const invite = check?.data as { email: string; full: boolean } | null | undefined;
  return (
    <main className="narrow">
      <h1>Job Radar</h1>
      <p className="muted">A daily list of jobs, each checked against your resume.</p>
      {!invite ? (
        <div className="panel" role="alert"><h2>This invite link doesn&apos;t work</h2><p>It may have expired, or already been used. Ask for a new one. Already set up? <Link href="/login">Sign in</Link>.</p></div>
      ) : invite.full ? (
        <div className="panel" role="alert"><h2>No places left right now</h2><p>Job Radar is at its user limit. Your invite still works once a place opens; ask whoever sent it.</p></div>
      ) : (
        <>
          {sent ? <div className="panel" role="status"><h2>Check your email</h2><p>We sent a sign-up link to {invite.email}. It works once and expires in an hour. Nothing after a few minutes? Look in spam, or send it again.</p></div> : null}
          {error ? <p className="problem" role="alert">The email couldn&apos;t be sent. Wait a minute and try again.</p> : null}
          <p>You&apos;re invited. Your account will be for <strong>{invite.email}</strong>.</p>
          <p className="muted">We&apos;ll email you a link to confirm it&apos;s you, then you add your resume and say what you&apos;re looking for. You can unsubscribe from the daily email at any time.</p>
          <form action={join} className="stack">
            <input type="hidden" name="code" value={code} />
            <SubmitButton pendingText="Sending…">{sent ? "Send it again" : "Email me a sign-up link"}</SubmitButton>
          </form>
        </>
      )}
    </main>
  );
}
