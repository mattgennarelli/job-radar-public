/** Fictional users and jobs in the LOCAL stack, and apps/web/.env.local pointing at it. */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import pg from "pg";
import { insertFakeData, PEOPLE } from "./fake-data";
import { localStack } from "./local";
import { insertOpenPostings } from "./open-postings";

const stack = localStack();
const admin = createClient(stack.url, stack.serviceKey, { auth: { persistSession: false } });
const ids: Record<string, string> = {};
const existing = (await admin.auth.admin.listUsers()).data.users;
for (const p of PEOPLE) {
  const found = existing.find((u) => u.email === p.email);
  ids[p.key] = found?.id ?? (await admin.auth.admin.createUser({ email: p.email, email_confirm: true })).data.user!.id;
}
const db = new pg.Client({ connectionString: stack.dbUrl });
await db.connect();
await insertFakeData(db, ids);
await insertOpenPostings(db);
const secret = randomBytes(32).toString("hex");
await db.query("insert into private.app_secrets (name, value) values ('web_write', $1) on conflict (name) do update set value = excluded.value", [secret]);
await db.query("delete from user_quota");
await db.query("delete from invites");
await db.end();
// keep anything else you added (e.g. ANTHROPIC_API_KEY); the write secret is local-only and shared with the local database
const envFile = new URL("../.env.local", import.meta.url);
const mine = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "WEB_WRITE_SECRET"];
const kept = existsSync(envFile) ? readFileSync(envFile, "utf8").split("\n").filter((l) => l && !mine.some((k) => l.startsWith(`${k}=`))) : [];
writeFileSync(envFile, [`SUPABASE_URL=${stack.url}`, `SUPABASE_ANON_KEY=${stack.anonKey}`, `WEB_WRITE_SECRET=${secret}`, ...kept, ""].join("\n"));
console.log(`seeded ${PEOPLE.map((p) => p.email).join(", ")}; sign-in mail: ${stack.mailUrl}`);
