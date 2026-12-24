/** Build with marked dummy secrets and fail if any of them, or the service role, can be downloaded by a browser. */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const secrets = Object.fromEntries(["SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY", "WEB_WRITE_SECRET", "ANTHROPIC_API_KEY"].map((k) => [k, `bundle-canary-${k.toLowerCase()}`]));
const walk = (dir) => (existsSync(dir) ? readdirSync(dir).flatMap((f) => (statSync(`${dir}/${f}`).isDirectory() ? walk(`${dir}/${f}`) : [`${dir}/${f}`])) : []);

// the source never asks for the service role at all
for (const f of walk(`${root}src`)) if (/SERVICE_ROLE|service_role|serviceKey/.test(readFileSync(f, "utf8"))) throw new Error(`service role referenced in ${f.slice(root.length)}`);

execFileSync("npx", ["next", "build", "--webpack"], { cwd: root, stdio: "ignore", env: { ...process.env, ...secrets, SUPABASE_URL: "http://127.0.0.1:9", NEXT_TELEMETRY_DISABLED: "1" } });
// what a browser can fetch: the static assets and anything prerendered at build time
const served = [...walk(`${root}.next/static`), ...walk(`${root}.next/server/app`).filter((f) => /\.(html|rsc)$/.test(f))];
if (served.length < 5) throw new Error("no build output found");
const bad = served.filter((f) => /bundle-canary-|SERVICE_ROLE|service_role/.test(readFileSync(f, "utf8")));
if (bad.length) throw new Error(`secret or service role in: ${bad.map((f) => f.slice(root.length)).join(", ")}`);
console.log(`check-bundle: ${served.length} browser-served files, no secrets and no service role`);
