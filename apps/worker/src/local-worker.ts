/**
 * LOCAL development only: does for the local stack what the GitHub workflows do in production, with mail written to
 * out/local-mail/ instead of sent. Reads only ANTHROPIC_API_KEY from the root .env (never the database or mail settings).
 *   tsx src/local-worker.ts first            grade and "send" new users' first matches, once
 *   tsx src/local-worker.ts watch            the same, every 5 seconds, until stopped
 *   tsx src/local-worker.ts daily            the daily run (no fetching) then tomorrow morning's delivery
 */
import { readFileSync } from "node:fs";
import { connect } from "./db.js";
import { runDaily } from "./daily.js";
import { deliverDue, type DeliverDeps } from "./deliver.js";
import { runFirstMatches } from "./first-matches.js";
import { DEFAULT_DAILY_CAP_USD, installLedger } from "./ledger.js";
import { fileMailer } from "./mailer.js";
import { anthropicVerifier } from "./pipeline.js";

const root = new URL("../../../", import.meta.url);
const key = /^ANTHROPIC_API_KEY=["']?([^"'\n]+)/m.exec(readFileSync(new URL(".env", root), "utf8"))?.[1]?.trim();
if (!key) throw new Error("no ANTHROPIC_API_KEY in .env");
process.env.ANTHROPIC_API_KEY = key;
const pool = connect("postgresql://postgres:postgres@127.0.0.1:54322/postgres");      // the local stack default, never anything else (secret-scan:allow)
installLedger(pool);
const deliver: DeliverDeps = {
  mailer: fileMailer(new URL("out/local-mail/", root).pathname), alert: async (s, b) => console.error(`[alert] ${s}: ${b.slice(0, 300)}`),
  now: new Date(), from: "Job Radar <local@example.test>", unsubBase: "https://example.invalid/unsubscribe", unsubSecret: "local", resolveUrl: async () => null, checkLink: async () => true, sheet: null,
};
const first = async () => {
  for (const r of await runFirstMatches(pool, { verifier: anthropicVerifier(), deliver: { ...deliver, now: new Date() } })) console.log(`first matches: ${r.ok ? `${r.verified} graded, $${r.costUsd.toFixed(4)}, digest ${r.outcome}` : `FAILED ${r.error}`}`);
};
const mode = process.argv[2] ?? "first";
if (mode === "first") await first();
else if (mode === "watch") for (;;) { await first(); await new Promise((r) => setTimeout(r, 5000)); }
else if (mode === "daily") {
  const report = await runDaily(pool, {
    alert: deliver.alert, capUsdPerDay: DEFAULT_DAILY_CAP_USD, verifier: anthropicVerifier(), embedder: null,
    ingest: { only: ["none"] }, extract: { system: "", prefilter: () => ({ keep: false }), extractor: async () => { throw new Error("local runs extract nothing"); } } as never,
    batchVerifier: async () => { throw new Error("local runs grade synchronously"); }, syncMaxVerify: 1e9,
  });
  console.log("daily:", JSON.stringify({ match: report.match.map((m) => ({ ok: m.ok, graded: m.verifiedNow })), failures: report.failures }));
  const tomorrow = new Date(Date.now() + 86_400_000);
  tomorrow.setUTCHours(15, 0, 0, 0);
  console.log("deliver:", (await deliverDue(pool, { ...deliver, now: tomorrow })).map((o) => `${o.outcome}${o.newCount != null ? ` (${o.newCount} new)` : ""}`).join(", "));
} else console.error("usage: local-worker.ts first|watch|daily");
if (mode !== "watch") await pool.end();
