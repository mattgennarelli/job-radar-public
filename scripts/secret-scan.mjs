#!/usr/bin/env node
// Fails (exit 1) if a credential pattern appears in tracked files, staged files, or text piped on stdin (e.g. test / CI output).
//   node scripts/secret-scan.mjs            scan every tracked file
//   node scripts/secret-scan.mjs --staged   scan the staged versions (pre-commit)
//   some-command 2>&1 | node scripts/secret-scan.mjs --stdin
// A line containing "secret-scan:allow" is ignored (fake fixtures). Matches are reported by file:line and pattern name only, never the value.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const PATTERNS = [
  ["Anthropic API key", /sk-ant-[A-Za-z0-9_-]{20,}/],
  ["OpenAI-style key", /\bsk-[A-Za-z0-9]{32,}\b/],
  ["private key block", /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/],
  ["service-account JSON", /"type"\s*:\s*"service_account"/],
  ["JSON private_key field", /"private_key"\s*:\s*"-----BEGIN/],
  ["GitHub token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/],
  ["Resend key", /\bre_[A-Za-z0-9]{20,}\b/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["JWT (Supabase keys)", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  ["Postgres URL with password", /postgres(?:ql)?:\/\/[^:\s/@]+:(?!password\b|\[?YOUR|<|\*+|\{|\$)[^@\s/]{6,}@/i],
  ["app-password assignment", /\b(?:SMTP_APP_PASSWORD|GH_DISPATCH_TOKEN|SUPABASE_SERVICE_ROLE_KEY|ANTHROPIC_API_KEY)\s*=\s*['"]?[A-Za-z0-9_\-./+]{12,}/],
];

const stdinMode = process.argv.includes("--stdin"), staged = process.argv.includes("--staged");
const scan = (name, text) => {
  const hits = [];
  text.split("\n").forEach((line, i) => {
    if (line.includes("secret-scan:allow")) return;
    for (const [label, re] of PATTERNS) if (re.test(line)) hits.push(`${name}:${i + 1}: ${label}`);
  });
  return hits;
};

let hits = [];
if (stdinMode) hits = scan("<stdin>", readFileSync(0, "utf8"));
else {
  const files = staged
    ? execFileSync("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMR"], { encoding: "utf8" }).split("\n").filter(Boolean)
    : execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n").filter(Boolean);
  for (const f of files) {
    if (/\.(png|jpe?g|gif|pdf|ico|woff2?|lock|lockb)$/i.test(f) || f === "pnpm-lock.yaml" || f === "scripts/secret-scan.mjs") continue;
    let text;
    try { text = staged ? execFileSync("git", ["show", `:${f}`], { encoding: "utf8", maxBuffer: 64 << 20 }) : readFileSync(f, "utf8"); } catch { continue; }
    hits.push(...scan(f, text));
  }
}
if (hits.length) { console.error(`secret-scan: ${hits.length} possible secret(s) found (values not shown):\n${hits.map((h) => `  ${h}`).join("\n")}`); process.exit(1); }
console.log(`secret-scan: clean (${stdinMode ? "stdin" : staged ? "staged files" : "tracked files"})`);
