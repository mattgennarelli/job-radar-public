import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { supabaseEnv } from "./lib/env";

/** Refreshes the session cookie and keeps signed-out visitors off the private pages. */
export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });
  const { url, anonKey } = supabaseEnv();
  const db = createServerClient(url, anonKey, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (list) => {
        for (const c of list) request.cookies.set(c.name, c.value);
        response = NextResponse.next({ request });
        for (const c of list) response.cookies.set(c.name, c.value, c.options);
      },
    },
  });
  const { data } = await db.auth.getClaims();
  if (!data?.claims) return NextResponse.redirect(new URL("/login", request.url));
  return response;
}

// only the private pages: sign-in and static files never touch Supabase here
export const config = { matcher: ["/matches/:path*", "/tracker/:path*", "/profile/:path*", "/criteria/:path*"] };
