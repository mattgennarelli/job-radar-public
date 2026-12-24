import { redeemInvite, setup } from "@/lib/account";
import { NavLinks } from "@/components/NavLinks";
import { requireUser } from "@/lib/supabase";
import { signOut } from "./actions";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const { db, user } = await requireUser();
  const mine = await db.from("users").select("id").maybeSingle();
  if (mine.error) throw new Error("could not load your account");
  const account = mine.data ? "member" : await redeemInvite(db);
  if (account === "none" || account === "full") {
    return (
      <main className="narrow">
        <h1>{account === "full" ? "No places left right now" : "This account isn't set up"}</h1>
        <p>{account === "full" ? "Job Radar is at its user limit. Ask whoever invited you." : `There is no invite for ${user.email}. Ask for an invite link, then open it.`}</p>
        <form action={signOut}><button type="submit" className="primary">Sign out</button></form>
      </main>
    );
  }
  const onboarded = (await setup(db)).criteria;                 // no page links until there are criteria: the steps lead there
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className="top">
        <span className="brand">Job Radar</span>
        {onboarded ? <NavLinks /> : null}
        <form action={signOut}><button type="submit" className="link" title={`Signed in as ${user.email}`}>Sign out</button></form>
      </header>
      <main id="main" tabIndex={-1}>{children}</main>
    </>
  );
}
