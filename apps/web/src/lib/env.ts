export function supabaseEnv(): { url: string; anonKey: string } {
  const url = process.env.SUPABASE_URL, anonKey = process.env.SUPABASE_ANON_KEY;
  if (!url || !anonKey) throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY must be set (see apps/web/.env.example)");
  return { url, anonKey };
}
