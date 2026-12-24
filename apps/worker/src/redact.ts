/**
 * Output redaction. Every secret value in the environment (and the useful pieces inside JSON / URL secrets) is replaced by
 * "[redacted:NAME]" in anything written to stdout / stderr / console, including crash messages, so no log, CI output or terminal
 * transcript can carry a credential. Installed first thing by the CLI, right after .env is loaded.
 */
const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PASS|PWD|DSN|CREDENTIAL|PRIVATE|_URL$|_JSON$)/i;
const SAFE_NAMES = new Set(["SUPABASE_URL", "UNSUBSCRIBE_BASE_URL", "ALERT_TO", "MAIL_FROM", "SMTP_USER", "OPERATOR_NAME", "MAIL_PROVIDER", "ADZUNA_APP_ID"]);

export function secretEntries(env: NodeJS.ProcessEnv): [string, string][] {
  const out = new Map<string, string>();
  const add = (name: string, v: unknown) => { if (typeof v === "string" && v.length >= 8) out.set(v, name); };
  for (const [name, value] of Object.entries(env)) {
    if (!value || SAFE_NAMES.has(name) || !SECRET_NAME.test(name)) continue;
    add(name, value);
    const t = value.trim();
    if (t.startsWith("{")) {                                  // JSON secrets (service-account key): the whole text, plus each long string inside
      try { const walk = (x: unknown): void => { if (typeof x === "string") add(name, x); else if (x && typeof x === "object") Object.values(x).forEach(walk); }; walk(JSON.parse(t)); } catch { /* not JSON */ }
      add(name, t.replace(/\\n/g, "\n"));
    }
    const m = t.match(/^[a-z][a-z0-9+.-]*:\/\/([^:/?#@]+):([^@/?#]+)@/i);   // URL secrets: the embedded password
    if (m) { add(name, decodeURIComponent(m[2]!)); add(name, m[2]!); }
    add(name, value.replace(/\n/g, "\\n"));
  }
  return [...out.entries()].sort((a, b) => b[0].length - a[0].length);
}

export function redactor(env: NodeJS.ProcessEnv = process.env): (s: string) => string {
  const entries = secretEntries(env);
  return (s) => { let r = s; for (const [v, name] of entries) if (r.includes(v)) r = r.split(v).join(`[redacted:${name}]`); return r; };
}

export function installRedaction(env: NodeJS.ProcessEnv = process.env): void {
  const red = redactor(env);
  for (const stream of [process.stdout, process.stderr]) {
    const orig = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
    (stream as unknown as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => orig(typeof chunk === "string" ? red(chunk) : Buffer.isBuffer(chunk) ? Buffer.from(red(chunk.toString("utf8"))) : chunk, ...rest);
  }
  const fatal = (e: unknown) => { process.stderr.write(`${red(e instanceof Error ? (e.stack ?? e.message) : String(e))}\n`); process.exit(1); };
  process.on("uncaughtException", fatal);
  process.on("unhandledRejection", fatal);
}
