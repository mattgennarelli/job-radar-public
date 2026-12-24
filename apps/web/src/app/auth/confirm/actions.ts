"use server";
import { redirect } from "next/navigation";
import { redeemInvite, setup } from "@/lib/account";
import { userClient } from "@/lib/supabase";

export async function confirmSignIn(form: FormData) {
  const tokenHash = String(form.get("token_hash") ?? "");
  const db = await userClient();
  const { error } = await db.auth.verifyOtp({ token_hash: tokenHash, type: "email" });
  if (error) redirect("/login?error=link");
  await redeemInvite(db, String(form.get("timezone") ?? ""));      // a new invitee becomes a user here
  const has = await setup(db);
  redirect(!has.profile ? "/profile" : !has.criteria ? "/criteria" : "/matches");
}
