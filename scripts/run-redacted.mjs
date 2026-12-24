// Loads .env into a child's environment and pipes the child's stdout/stderr through the same redaction the worker uses.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

const env = { ...process.env };
try {
  for (const line of readFileSync(new URL("../.env", import.meta.url), "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) v = v.slice(1, -1);
    if (env[m[1]] === undefined) env[m[1]] = v;
  }
} catch { /* no .env */ }
// HOSTED=1 scripts/with-env.sh ... points DATABASE_URL at the hosted Supabase database for that command only
if (process.env.HOSTED === "1" && env.SUPABASE_DATABASE_URL) env.DATABASE_URL = env.SUPABASE_DATABASE_URL;
const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PASS|PWD|DSN|CREDENTIAL|PRIVATE|_URL$|_JSON$)/i;
const SAFE = new Set(["SUPABASE_URL", "UNSUBSCRIBE_BASE_URL", "ALERT_TO", "MAIL_FROM", "SMTP_USER", "OPERATOR_NAME", "MAIL_PROVIDER", "ADZUNA_APP_ID"]);
const values = new Map();
const add = (n, v) => { if (typeof v === "string" && v.length >= 8) values.set(v, n); };
for (const [n, v] of Object.entries(env)) {
  if (!v || SAFE.has(n) || !SECRET_NAME.test(n)) continue;
  add(n, v);
  if (v.trim().startsWith("{")) { try { const w = (x) => { if (typeof x === "string") add(n, x); else if (x && typeof x === "object") Object.values(x).forEach(w); }; w(JSON.parse(v)); } catch {} add(n, v.replace(/\\n/g, "\n")); }
  const m = v.match(/^[a-z][a-z0-9+.-]*:\/\/([^:/?#@]+):([^@/?#]+)@/i);
  if (m) { add(n, m[2]); try { add(n, decodeURIComponent(m[2])); } catch {} }
}
const entries = [...values.entries()].sort((a, b) => b[0].length - a[0].length);
const red = (s) => { let r = s; for (const [v, n] of entries) if (r.includes(v)) r = r.split(v).join(`[redacted:${n}]`); return r; };

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) { console.error("usage: scripts/with-env.sh <command> [args...]"); process.exit(2); }
const child = spawn(cmd, args, { env, stdio: ["inherit", "pipe", "pipe"] });
const pipe = (src, dst) => { let buf = ""; src.setEncoding("utf8"); src.on("data", (d) => { buf += d; const i = buf.lastIndexOf("\n"); if (i >= 0) { dst.write(red(buf.slice(0, i + 1))); buf = buf.slice(i + 1); } }); src.on("end", () => { if (buf) dst.write(red(buf)); }); };
pipe(child.stdout, process.stdout); pipe(child.stderr, process.stderr);
child.on("exit", (code) => process.exit(code ?? 1));
