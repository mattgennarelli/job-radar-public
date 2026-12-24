import "server-only";
import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { supabaseEnv } from "./env";

/** The signed-in user's client: every query runs with their session, so row-level security applies. */
export async function userClient() {
  const jar = await cookies();
  const { url, anonKey } = supabaseEnv();
  return createServerClient(url, anonKey, {
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (list) => {
        // Server Components cannot set cookies; src/proxy.ts refreshes the session for them.
        try { for (const c of list) jar.set(c.name, c.value, c.options); } catch { /* read-only context */ }
      },
    },
  });
}

/** No session, no cookies: only used to ask Supabase Auth to email a sign-in link. */
export function anonClient() {
  const { url, anonKey } = supabaseEnv();
  return createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false, flowType: "implicit" } });
}

export async function requireUser() {
  const db = await userClient();
  const { data: { user } } = await db.auth.getUser();           // verified with the Auth server, not just read from the cookie
  if (!user) redirect("/login");
  return { db, user };
}
