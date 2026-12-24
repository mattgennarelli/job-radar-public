import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { supabaseEnv } from "./lib/env";

/** Refreshes the session cookie, keeps signed-out visitors off the private pages, and sends signed-in ones from the front page to their matches. */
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
  const front = request.nextUrl.pathname === "/";
  if (front === !data?.claims) return response;      // the front page for visitors, a private page for members
  const away = NextResponse.redirect(new URL(front ? "/matches" : "/login", request.url));
  for (const c of response.cookies.getAll()) away.cookies.set(c);      // keep a session that was just refreshed
  return away;
}

// the front page and the private pages: sign-in and static files never touch Supabase here
export const config = { matcher: ["/", "/matches/:path*", "/tracker/:path*", "/profile/:path*", "/criteria/:path*"] };
