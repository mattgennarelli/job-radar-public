"use server";
import { redirect } from "next/navigation";
import { z } from "zod/v4";
import { anonClient } from "@/lib/supabase";

const Code = z.string().regex(/^[A-Za-z0-9_-]{20,64}$/);

/** Emails the sign-up link. The account is created only if the database hook finds this invite for this address. */
export async function join(form: FormData) {
  const code = Code.safeParse(form.get("code"));
  if (!code.success) redirect("/join");
  const db = anonClient();
  const invite = (await db.rpc("web_invite_check", { p_code: code.data })).data as { email: string; full: boolean } | null;
  const back = `/join?code=${code.data}`;
  if (!invite) redirect(back);                                    // the page explains
  if (invite.full) redirect(back);
  const { error } = await db.auth.signInWithOtp({ email: invite.email, options: { shouldCreateUser: true, data: { invite: code.data } } });
  if (error) console.warn(`sign-up link not sent: ${error.code ?? error.status}`);      // never log the address
  redirect(`${back}&${error ? "error=send" : "sent=1"}`);
}
