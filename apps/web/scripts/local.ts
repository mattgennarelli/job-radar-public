/** Keys of the LOCAL Supabase stack, for seed and tests. Refuses anything that is not on this machine. */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export interface LocalStack { url: string; anonKey: string; serviceKey: string; dbUrl: string; mailUrl: string }

export function localStack(): LocalStack {
  const path = `${process.env.PATH}:${process.env.HOME}/.orbstack/bin`;
  const out = execFileSync("supabase", ["status", "-o", "env"], { cwd: fileURLToPath(new URL("../../..", import.meta.url)), encoding: "utf8", env: { ...process.env, PATH: path }, stdio: ["ignore", "pipe", "ignore"] });
  const v = Object.fromEntries([...out.matchAll(/^([A-Z_]+)="(.*)"$/gm)].map((m) => [m[1]!, m[2]!]));
  const stack = { url: v.API_URL!, anonKey: v.ANON_KEY!, serviceKey: v.SERVICE_ROLE_KEY!, dbUrl: v.DB_URL!, mailUrl: v.MAILPIT_URL ?? v.INBUCKET_URL! };
  for (const u of [stack.url, stack.dbUrl]) if (!["127.0.0.1", "localhost"].includes(new URL(u).hostname)) throw new Error("local stack only");
  return stack;
}
