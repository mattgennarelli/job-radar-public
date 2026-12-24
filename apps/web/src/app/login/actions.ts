"use server";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { z } from "zod/v4";
import { anonClient } from "@/lib/supabase";

/** Same answer, in the same time, whether or not the address is invited: the send happens after the response. */
export async function requestLink(form: FormData) {
  const email = z.email().max(254).safeParse(String(form.get("email") ?? "").trim().toLowerCase());
  if (!email.success) redirect("/login?error=email");
  after(async () => {
    const { error } = await anonClient().auth.signInWithOtp({ email: email.data, options: { shouldCreateUser: false } });
    if (error) console.warn(`sign-in link not sent: ${error.code ?? error.status}`);      // never log the address
  });
  redirect("/login?sent=1");
}
