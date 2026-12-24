import { redirect } from "next/navigation";
import { SubmitButton } from "@/components/SubmitButton";
import { TimezoneField } from "@/components/TimezoneField";
import { confirmSignIn } from "./actions";

/** A button, not an automatic sign-in: mail scanners that open links must not use up the one-time token. */
export default async function Confirm({ searchParams }: { searchParams: Promise<{ token_hash?: string }> }) {
  const { token_hash } = await searchParams;
  if (!token_hash) redirect("/login?error=link");
  return (
    <main className="narrow">
      <h1>Finish signing in</h1>
      <p className="muted">Press the button to sign in to Job Radar. The link from your email works once.</p>
      <form action={confirmSignIn} className="stack">
        <input type="hidden" name="token_hash" value={token_hash} />
        <TimezoneField />
        <SubmitButton pendingText="Signing in…">Sign in</SubmitButton>
      </form>
    </main>
  );
}
