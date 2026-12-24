import { parseCriteria } from "./metros.js";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, withTx } from "./db.js";
import { anthropicBatchApi } from "./batch.js";
import { anthropicExtractor, assertRunSize, estimateCost, loadPrefilter, runExtract, runExtractBatch, selectPending } from "./extract.js";
import { parse as parseYaml } from "yaml";
import { buildExtractSystem, costUsd, VERIFY_MODEL, CriteriaConfig, parseTagVocab, preferredGeos, verifySignature } from "@job-radar/core";
import { anthropicSeniority, reclassifySeniority } from "./reclassify.js";
import { anthropicBatchVerifier, anthropicCategoryCaller, anthropicVerifier, dryRunUser } from "./pipeline.js";
import { recheckCategories } from "./fixups.js";
import { embedderFromEnv } from "./embed.js";
import { coverageAudit } from "./coverage.js";
import { loadManifest, seedsDir, userByKey } from "./manifest.js";
import { runDaily } from "./daily.js";
import { deliverDue } from "./deliver.js";
import { fileMailer, mailerFromEnv, makeAlerter } from "./mailer.js";
import { googleSheetsApi, makeSheetSync } from "./sheet.js";
import { seedUser, supabaseAuthUserId } from "./users.js";
import { ingestTotals, reconcileAggregators, runIngest, seedFromYaml } from "./ingest.js";
import { egress, resetEgress, setEgressStage } from "./db.js";
import { nonEssentialAllowed, recordEgress } from "./egress.js";
import { installRedaction } from "./redact.js";
import { checkArgs } from "./args.js";
import { DEFAULT_DAILY_CAP_USD, installLedger, spendByPurpose, spentToday, withSpend } from "./ledger.js";

const root = new URL("../../../", import.meta.url);
try { process.loadEnvFile(new URL(".env", root)); } catch { /* .env optional; real env wins */ }
installRedaction();                                              // no secret value can reach stdout / stderr / crash output

const args = process.argv.slice(2);
const argErrors = checkArgs(args);
if (argErrors.length) { console.error(`cli: ${argErrors.join("; ")}`); process.exit(2); }
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

const [cmd] = args;
const dry = flag("dry-run");                                     // checkArgs already refused it for commands without a dry run
const extractSystem = () => buildExtractSystem(parseTagVocab(readFileSync(new URL("data/tags.yaml", root), "utf8")));
const noiseWords = () => (parseYaml(readFileSync(new URL("data/prefilter.yaml", root), "utf8")) as { title_noise?: string[] }).title_noise ?? [];
const pool = connect();
// Egress guard: dry-runs, previews, re-verifies and reports are non-essential; past the cycle's hard stop they refuse to run (--force-egress overrides).
const ESSENTIAL = new Set(["daily", "deliver", "alert-test", "daily-done", "seed-sources", "seed-users", "reconcile", "sheet-sync", "sheet-init", "create-invite", "user-cap", "first-matches"]);
const nonEssential = !!cmd && (!ESSENTIAL.has(cmd) || ((cmd === "daily" || cmd === "deliver" || cmd === "sheet-sync") && flag("dry-run")));
resetEgress(); setEgressStage(cmd ?? "other");
installLedger(dry ? null : pool);                                // every LLM call below is written to llm_ledger (a dry run makes none)
try {
  if (nonEssential && !flag("force-egress")) {
    const g = await nonEssentialAllowed(pool);
    if (!g.ok) throw new Error(`egress guard: ${(g.bytes! / 1e9).toFixed(2)} GB used this billing cycle (hard stop for non-essential work: 3.5 GB). "${cmd}" is not run; pass --force-egress to override.`);
  }
  const nameOverrides = (): Record<string, string> => { try { return (parseYaml(readFileSync(new URL("data/company_names.yaml", root), "utf8")) as { names?: Record<string, string> })?.names ?? {}; } catch { return {}; } };
  if (cmd === "seed-sources") {
    let n = 0;
    for (const f of readdirSync(new URL("data/", root)).filter((x) => /^sources(\..+)?\.yaml$/.test(x)).sort().map((x) => `data/${x}`)) n += await seedFromYaml(pool, readFileSync(new URL(f, root), "utf8"), nameOverrides());
    console.log(`seeded ${n} sources. Their postings are extracted by the daily run inside the daily spend cap; to extract them sooner outside the cap, run  estimate-extract --batch --source=<name>  and then  extract --batch --source=<name> --confirm-large.`);
  } else if (cmd === "ingest") {
    const adzuna = process.env.ADZUNA_APP_ID && process.env.ADZUNA_APP_KEY ? { appId: process.env.ADZUNA_APP_ID, appKey: process.env.ADZUNA_APP_KEY } : undefined;
    const stats = await runIngest(pool, {
      dryRun: flag("dry-run"), adzuna, only: opt("source")?.split(","), fullSweep: flag("full-sweep"),
      userAgent: `job-radar/2.0 (contact: ${process.env.ALERT_TO ?? "unset"})`,
    });
    console.table(stats.map(({ warnings, error, ...s }) => ({ ...s, warn: warnings.length, error: error?.slice(0, 60) })));
    console.log(`INGEST TOTALS ${JSON.stringify(ingestTotals(stats))}`);
    if (stats.some((s) => !s.ok)) process.exitCode = 1;
  } else if (cmd === "reclassify-seniority") {
    if (!flag("confirm") && !dry) throw new Error("reclassify-seniority re-runs the model over thousands of rows. Ask the user first, then pass --confirm.");
    const st = await reclassifySeniority(pool, anthropicSeniority(), { dryRun: flag("dry-run") });
    console.log({ ...st, costUsd: Number(st.costUsd.toFixed(4)) });
  } else if (cmd === "repay-estimate" || cmd === "repay-run") {
    // Re-extract ONLY non-US-located postings (+ implausibly large stored pay) to capture pay_currency; writes only pay fields.
    const { selectRepay, runRepay } = await import("./repay.js");
    const { estimateCost } = await import("./extract.js");
    const rows = await selectRepay(pool, { onlyWithPay: flag("only-with-pay") });
    const est = estimateCost(rows, extractSystem().length, { batch: true });
    console.log({ selected: rows.length, withPay: rows.filter((r) => r.hasPay).length, hugePay: rows.filter((r) => r.reason === "huge_pay").length, estInputTokens: est.inputTokens, estCostUsd: Number(est.costUsd.toFixed(3)) });
    if (cmd === "repay-run") {
      const max = Number(opt("max-cost") ?? 1);
      if (est.costUsd > max) throw new Error(`estimated $${est.costUsd.toFixed(2)} exceeds --max-cost=${max}; ask the user`);
      const st = await runRepay(pool, rows, { batchApi: anthropicBatchApi(), system: extractSystem(), pollMs: 20_000, resumeIds: opt("resume-batch")?.split(",") });
      console.log({ ...st, costUsd: Number(st.costUsd.toFixed(4)) });
    }
  } else if (cmd === "rules-impact") {
    // Read-only: what a user's seed criteria would do to the rows already delivered (kept / dropped / new order). Writes nothing.
    const { users, read } = loadManifest(root);
    const u = userByKey(users, opt("user"));
    const crit = CriteriaConfig.parse(JSON.parse(read(u.criteria)));
    const prof = (await pool.query<{ id: string; resume_text: string }>("select u.id, p.resume_text from users u join profiles p on p.user_id=u.id where u.email=$1", [u.email])).rows[0]!;
    const { candidateYoe, ParsedProfile, rankScore, applyHardFilters, summarizeRequirements } = await import("@job-radar/core");
    const cy = candidateYoe(prof.resume_text, ParsedProfile.parse(u.parsed_profile));
    const rows = (await pool.query<any>(`select p.company, p.title, p.posted, p.last_seen, m.score::float old, m.verify_result vr, e.facts from matches m join postings p on p.id=m.posting_id join posting_extracts e on e.posting_id=m.posting_id where m.user_id=$1 and m.verify_result->>'category' <> 'other' and m.delivered_at is ${flag("undelivered") ? "null" : "not null"}`, [prof.id])).rows;
    const now = new Date();
    const out = rows.map((r: any) => {
      const rk = rankScore(crit, { fit: r.vr.fit, category_fit: r.vr.category_fit, level_fit: r.vr.level_fit, company: r.company, category: r.vr.category, facts: r.facts, reqs: r.vr.requirements, posted: r.posted, anchor: r.last_seen, now, title: r.title, candidateYoe: cy });
      const hard = applyHardFilters(crit.hard, { title: r.title, company: r.company, facts: r.facts }, { candidateYoe: cy });
      const cut = !hard.pass ? hard.reason : crit.output.min_required_match > 0 && rk.share != null && rk.share < crit.output.min_required_match ? "<50% required" : !crit.rank.scoring && r.vr.fit < (crit.output.min_score ?? 0) ? "fit floor" : null;
      return { company: r.company, title: r.title.slice(0, 40), tier: rk.tier, share: rk.share == null ? null : Math.round(rk.share * 100), fit: r.vr.fit, category_fit: r.vr.category_fit, level_fit: r.vr.level_fit, key: rk.score, old: r.old, cut, note: summarizeRequirements(r.vr.requirements, 4, { facts: r.facts, candidateYoe: cy }).missing[0] ?? "" };
    });
    const oldOrder = [...out].sort((a, b) => b.old - a.old).map((x) => x.company + x.title);
    const kept = out.filter((x) => !x.cut).sort((a, b) => b.key - a.key);
    console.log({ candidateYoe: cy, rows: out.length, kept: kept.length, dropped: out.length - kept.length });
    console.table([...kept.map((x, i) => ({ rank: i + 1, was: oldOrder.indexOf(x.company + x.title) + 1, company: x.company, title: x.title, tier: x.tier, req: `${x.share}%`, fit: x.fit, note: x.note })), ...out.filter((x) => x.cut).map((x) => ({ rank: "—", was: oldOrder.indexOf(x.company + x.title) + 1, company: x.company, title: x.title, tier: x.tier, req: `${x.share}%`, fit: x.fit, note: `CUT: ${x.cut}` }))]);
  } else if (cmd === "seed-users") {
    const { users, read } = loadManifest(root);
    const { deriveMissingTags, anthropicTagLLM } = await import("./tags-derive.js");
    let added = 0;
    for (const u of users) {
      const authId = flag("supabase-auth") ? await supabaseAuthUserId(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, u.email) : undefined;
      const existed = ((await pool.query("select 1 from users where email=$1", [u.email])).rowCount ?? 0) > 0;
      let criteria = JSON.parse(read(u.criteria));
      // categories without function_tags get them derived from their description (no hand-written tags per user)
      if (CriteriaConfig.parse(criteria).categories.some((c) => c.function_tags.length === 0) && process.env.ANTHROPIC_API_KEY) {
        const d = await deriveMissingTags(pool, criteria, anthropicTagLLM());
        criteria = d.config;
        for (const x of d.derived) console.log(`${u.key}: derived tags for "${x.category}": ${x.tags.join(", ")}`);
      }
      const id = await seedUser(pool, { email: u.email, timezone: u.timezone, plan: u.plan, resumeText: read(u.profile), parsedProfile: u.parsed_profile, criteria, authId, trusted: u.trusted_recipient ?? false } as never);
      console.log(u.key, id);
      if (!existed) added++;
    }
    // a newly added user's pool: extract the existing postings their criteria want (the pre-extract filter covers every user), within a cost guard
    if (added && !flag("no-backfill")) {
      const pf = (await loadPrefilter(pool, noiseWords())).filter;
      const sel = await selectPending(pool, { prefilter: pf });
      const est = estimateCost(sel.rows, extractSystem().length, { batch: true });
      console.log(`backfill for new user(s): ${est.postings} postings pending, est $${est.costUsd.toFixed(2)}`);
      const cap = Number(opt("backfill-max-cost") ?? 3);
      if (est.postings && est.costUsd <= cap && process.env.ANTHROPIC_API_KEY && flag("confirm")) {
        const st = await withSpend({ purpose: "backfill", oneTime: true, note: "seed-users backfill" }, () => runExtractBatch(pool, { batchApi: anthropicBatchApi(), system: extractSystem(), prefilter: pf, confirmLarge: true, maxCostUsd: cap, pollMs: 20_000 }));
        console.log("backfill extract:", { extracted: st.extracted, failed: st.failed, costUsd: Number(st.costUsd.toFixed(4)) });
      } else if (est.postings) console.log(`backfill NOT run (needs an explicit go-ahead; est $${est.costUsd.toFixed(2)}, outside the daily cap): re-run  seed-users --confirm  (max $${cap}, change with --backfill-max-cost=)`);
    }
  } else if (cmd === "derive-tags") {
    // propose (or with --write, store) derived function_tags for categories that have none, or all with --force; prints the tags
    const { users, read } = loadManifest(root);
    const u = userByKey(users, opt("user"));
    const { deriveMissingTags, anthropicTagLLM } = await import("./tags-derive.js");
    const d = await deriveMissingTags(pool, JSON.parse(read(u.criteria)), anthropicTagLLM(), { force: flag("force") });
    for (const x of d.derived) console.log(`${x.category}: ${x.tags.join(", ")}`);
    if (flag("write")) { await pool.query("update criteria set config=$2 from users uu where uu.id=criteria.user_id and uu.email=$1", [u.email, d.config]); console.log("written"); }
  } else if (cmd === "coverage") {
    const { users } = loadManifest(root);
    const u = userByKey(users, opt("user"));
    if (!opt("place") || !opt("sources")) throw new Error("coverage needs --place=<text> --sources=<k,k>");
    const r = await coverageAudit(pool, u.email, opt("sources")!.split(","), opt("place")!, new URL(`out/${u.key}/coverage.txt`, root).pathname, new URL(`out/${u.key}/verified.json`, root).pathname);
    console.log(r.rows, r.stageCount); console.log(r.lines.join("\n"));
  } else if (cmd === "dry-run") {
    // the REAL match + digest code path for one user, inside a rolled-back transaction: nothing stored, mailed or written to a Sheet
    const { users } = loadManifest(root);
    const u = userByKey(users, opt("user"));
    const { previewUser } = await import("./preview.js");
    const r = await withSpend({ purpose: "preview" }, () => previewUser(pool, u.email, { verifier: anthropicVerifier(), outDir: new URL(`out/${u.key}/`, root).pathname, label: u.key, enableCategories: opt("what-if-enable")?.split("|"), contactName: process.env.OPERATOR_NAME,
      days: opt("days") ? Number(opt("days")) : undefined, maxCostUsd: opt("max-cost") ? Number(opt("max-cost")) : undefined, capOverride: opt("verify-cap") ? Number(opt("verify-cap")) : undefined, concurrency: opt("concurrency") ? Number(opt("concurrency")) : undefined,
      batchVerifier: flag("batch") ? anthropicBatchVerifier(anthropicBatchApi(), undefined, { pollMs: 15_000 }) : undefined, embedder: embedderFromEnv(), thresholds: opt("thresholds")?.split(",").map(Number) }));
    console.log(JSON.stringify({ ...r, digest: undefined, trace: undefined, dayRuns: undefined }, null, 2));
    const table = (rows: typeof r.trace) => console.table(rows.map((t) => ({ "#": t.pos ?? "", company: t.company.slice(0, 22), title: t.title.slice(0, 46), category: t.category, level: t.level, yoe: t.needYoe ?? "", location: t.location.slice(0, 26), nonUS: t.nonUs ? "Y" : "", posted: t.posted.replace("posted ", ""), tier: t.tier ?? "", fit: t.fit, outcome: t.outcome, detail: (t.detail ?? "").slice(0, 56) })));
    const SWE = /(\b(software|backend|back-end|frontend|front-end|full[- ]?stack|platform|infrastructure|devops|sre|security|data|ml|machine learning)\b.*\b(engineer|developer)\b|member of (the )?technical staff|\bswe\b)/i, NOT_SWE = /forward.?deployed|solutions|deployed|customer|sales|product|support|consult|implementation|deployment|sales/i;
    const senior = (t: { level: string; needYoe: number | null }) => (t.needYoe != null && t.needYoe >= 4) || ["senior_ic", "staff_principal_ic", "manager", "director", "vp", "md_partner"].includes(t.level);
    if (flag("trace") || opt("days")) {
      const order = (t: { outcome: string; pos?: number }) => (t.outcome === "picked" ? t.pos! : 1000);
      for (const dr of r.dayRuns) {
        const picked = dr.trace.filter((t) => t.outcome === "picked").sort((x, y) => order(x) - order(y));
        console.log(`\n=== day ${dr.day}: ${picked.length} picked (${dr.outcome}) ===`);
        table(flag("trace") ? [...dr.trace].sort((x, y) => order(x) - order(y) || y.fit - x.fit) : picked);
        if (picked.length) console.log(`shares: pure SWE ${picked.filter((t) => SWE.test(t.title) && !NOT_SWE.test(t.title)).length}/${picked.length}, non-US ${picked.filter((t) => t.nonUs).length}/${picked.length}, too senior ${picked.filter(senior).length}/${picked.length}`);
      }
    }
    if (r.digest) console.log("\n" + r.digest.subject + "\n\n" + r.digest.text);
  } else if (cmd === "activate") {
    // two gated steps for a paused user: (1) stage = parse resume -> show profile -> dry-run -> stop; (2) --confirm = apply, verify, send the first digest, fill the Sheet
    const act = await import("./activate.js");
    const { anthropicTagLLM } = await import("./tags-derive.js");
    const { previewUser } = await import("./preview.js");
    const { users } = loadManifest(root);
    const u = userByKey(users, opt("user"));
    const outRoot = new URL("out", root).pathname;
    if (!flag("confirm")) {
      const need = (k: string) => opt(k) ?? (() => { throw new Error(`activate needs --${k}=...`); })();
      const staged = await withSpend({ purpose: "onboarding", oneTime: true, note: `activate ${u.key}: resume parse` }, () => act.stageActivation(pool, { key: u.key, email: need("email"), sheetId: need("sheet"), resumeFile: need("resume"), outRoot, llm: anthropicTagLLM() }));
      console.log(act.describeProfile(staged));
      const r = await withSpend({ purpose: "onboarding", oneTime: true, note: `activate ${u.key}: dry-run` }, () => previewUser(pool, u.email, { verifier: anthropicVerifier(), outDir: `${outRoot}/${u.key}/`, label: u.key, maxCostUsd: Number(opt("max-cost") ?? 1), capOverride: 5000, concurrency: 6, contactName: process.env.OPERATOR_NAME, embedder: embedderFromEnv(), profileOverride: { resumeText: staged.resumeText, parsedProfile: staged.parsedProfile } }));
      console.log("\nSUPPLY (verified per category):", JSON.stringify(r.supply), "\ncost:", JSON.stringify((r.match as { tokens_and_cost?: unknown }).tokens_and_cost));
      if (r.digest) console.log("\n" + r.digest.subject + "\n\n" + r.digest.text);
      console.log(`\nDRY RUN ONLY: nothing sent, stored or written. If this looks right:  activate --user=${u.key} --confirm`);
    } else {
      const sp = act.stagedPath(outRoot, u.key);
      const staged = JSON.parse(readFileSync(sp, "utf8")) as import("./activate.js").Staged;
      const id = (await pool.query<{ id: string }>("select id from users where email=$1", [u.email])).rows[0]?.id;
      if (!id) throw new Error(`no user row for ${u.email}`);
      await pool.query("update users set email=$2, sheet_id=$3, status='active' where id=$1", [id, staged.email, staged.sheetId]);
      await pool.query("update profiles set resume_text=$2, parsed_profile=$3 where user_id=$1", [id, staged.resumeText, JSON.stringify(staged.parsedProfile)]);
      // keep the manifest in step so seed-users doesn't undo it
      const yp = new URL("users.yaml", seedsDir(root));
      let y = readFileSync(yp, "utf8");
      y = y.replace(new RegExp(`(- key: ${u.key}\\n\\s+email: )\\S+`), `$1${staged.email}`).replace(new RegExp(`(- key: ${u.key}[\\s\\S]*?status: )paused`), "$1active");
      if (!/sheet_id/.test(y.split(/- key: /).find((b) => b.startsWith(u.key)) ?? "")) y = y.replace(new RegExp(`(- key: ${u.key}\\n\\s+email: \\S+\\n)`), `$1    sheet_id: ${staged.sheetId}\n`);
      writeFileSync(yp, y);
      const m = await withSpend({ purpose: "backfill", oneTime: true, note: `activate ${u.key}: first verify` }, () => dryRunUser(pool, staged.email, { verifier: anthropicVerifier(), outRoot: "/dev/null", label: u.key, live: true, maxCostUsd: Number(opt("max-cost") ?? 2), capOverride: 5000, concurrency: 6, embedder: embedderFromEnv() }));
      console.log("verified:", JSON.stringify((m.report as { funnel: unknown }).funnel));
      const { mailer: live, from } = mailerFromEnv(process.env);
      if (!live) throw new Error("mail is not configured");
      const api = await googleSheetsApi(process.env.GOOGLE_SERVICE_ACCOUNT_JSON ?? (() => { throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not set"); })());
      const { JOBS_SPEC, DETAILS_SPEC } = await import("./sheet.js");
      await api.ensureTab(staged.sheetId, JOBS_SPEC); await api.ensureTab(staged.sheetId, DETAILS_SPEC);
      const alert = makeAlerter(live, { to: process.env.ALERT_TO || process.env.SMTP_USER, from });
      const { deliverUser } = await import("./deliver.js");
      const res = await deliverUser(pool, id, { mailer: live, alert, now: new Date(), from, unsubBase: process.env.UNSUBSCRIBE_BASE_URL || null, unsubSecret: process.env.UNSUBSCRIBE_SECRET, unsubMailto: process.env.ALERT_TO || process.env.SMTP_USER, contactName: process.env.OPERATOR_NAME, sheet: makeSheetSync(api, (cfg) => preferredGeos(parseCriteria(cfg))), ignoreClock: true });
      console.log("first digest:", JSON.stringify(res));
    }
  } else if (cmd === "coverage-check") {
    // what would these criteria find in today's pool, per category (no model calls except --derive-tags; nothing stored)
    const { coverageCheck } = await import("./onboarding.js");
    const { deriveMissingTags, anthropicTagLLM } = await import("./tags-derive.js");
    let criteria = JSON.parse(readFileSync(opt("criteria") ?? (() => { throw new Error("coverage-check needs --criteria=file.json"); })(), "utf8"));
    if (flag("derive-tags")) { const d = await deriveMissingTags(pool, criteria, anthropicTagLLM()); criteria = d.config; for (const x of d.derived) console.log(`derived "${x.category}": ${x.tags.join(", ")}`); }
    const r = await coverageCheck(pool, criteria, { resumeText: opt("resume") ? readFileSync(opt("resume")!, "utf8") : undefined, noiseWords: noiseWords() });
    console.log(JSON.stringify(r, null, 2));
  } else if (cmd === "fix-managers") {
    const { adjustSeniority } = await import("@job-radar/core");
    const rows = (await pool.query<{ id: string; title: string }>("select p.id, p.title from postings p join posting_extracts e on e.posting_id=p.id where e.facts->>'seniority'='manager'")).rows;
    const moved: Record<string, number> = {};
    for (const r of rows) { const n = adjustSeniority(r.title, "manager"); if (n !== "manager") { moved[n] = (moved[n] ?? 0) + 1; await pool.query("update posting_extracts set facts = jsonb_set(facts,'{seniority}',to_jsonb($2::text)) where posting_id=$1", [r.id, n]); } }
    console.log({ managers: rows.length, moved });
  } else if (cmd === "sheet-init" || cmd === "sheet-sync") {
    const { users } = loadManifest(root);
    const u = userByKey(users, opt("user"));
    const row = (await pool.query<{ id: string; sheet_id: string | null }>("select id, sheet_id from users where email=$1", [u.email])).rows[0];
    if (!row?.sheet_id) throw new Error(`${u.email} has no sheet_id (set sheet_id in users.yaml in your seeds folder and re-run seed-users)`);
    const api = await googleSheetsApi(process.env.GOOGLE_SERVICE_ACCOUNT_JSON ?? (() => { throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not set"); })());
    const { JOBS_SPEC, DETAILS_SPEC, JOBS } = await import("./sheet.js");
    if (cmd === "sheet-init") { await api.ensureTab(row.sheet_id, JOBS_SPEC); await api.ensureTab(row.sheet_id, DETAILS_SPEC); console.log({ sheet: row.sheet_id, tabs: [JOBS_SPEC.title, DETAILS_SPEC.title], jobsHeaders: JOBS_SPEC.headers, detailsHeaders: DETAILS_SPEC.headers }); }
    else if (dry) {
      const { previewSheetSync } = await import("./sheet-preview.js");
      console.log(JSON.stringify(await previewSheetSync(api, pool, row.id), null, 2));
    } else {
      const r = await makeSheetSync(api, (cfg) => preferredGeos(parseCriteria(cfg))).sync(pool, row.id);
      const rows = (await api.getValues(row.sheet_id, `${JOBS}!P2:P`)).filter((x) => x[0]).length;
      console.log({ ...r, jobRowsInSheet: rows });
    }
  } else if (cmd === "sheet-dump") {
    // read-only: the live Jobs tab as plain rows (for before/after comparisons)
    const { users } = loadManifest(root);
    const u = userByKey(users, opt("user"));
    const row = (await pool.query<{ sheet_id: string }>("select sheet_id from users where email=$1", [u.email])).rows[0]!;
    const api = await googleSheetsApi(process.env.GOOGLE_SERVICE_ACCOUNT_JSON ?? (() => { throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not set"); })());
    const vals = await api.getValues(row.sheet_id, "Jobs!A1:M");
    for (const r of vals) console.log(r.map((c) => String(c).replace(/^=HYPERLINK\("[^"]*","([^"]*)"\)$/, "$1")).join(" | "));
  } else if (cmd === "sheet-preview") {
    // Renders the new layout into TEMPORARY tabs of the user's sheet from existing matches (simulated statuses/closed row),
    // exports them as Google-rendered PDFs for review, then deletes the temp tabs. The real "Jobs" tab is never touched.
    const { users } = loadManifest(root);
    const u = userByKey(users, opt("user"));
    const row = (await pool.query<{ id: string; sheet_id: string; config: unknown }>("select u.id, u.sheet_id, c.config from users u join criteria c on c.user_id=u.id where u.email=$1", [u.email])).rows[0]!;
    const api = await googleSheetsApi(process.env.GOOGLE_SERVICE_ACCOUNT_JSON ?? (() => { throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not set"); })());
    const sheetMod = await import("./sheet.js");
    const { read } = loadManifest(root);
    const crit = CriteriaConfig.parse(JSON.parse(read(u.criteria)));     // preview the seed (new) rules, not what is stored yet
    const prof = (await pool.query<{ resume_text: string; parsed_profile: unknown }>("select resume_text, parsed_profile from profiles where user_id=$1", [row.id])).rows[0]!;
    const { candidateYoe, ParsedProfile } = await import("@job-radar/core");
    const all = (await pool.query<any>(`select m.posting_id, p.url, p.company, p.title, p.closed_at, p.posted, p.last_seen, m.status, m.notes, m.delivered_at, m.score::float score, m.verify_result vr, e.facts
       from matches m join postings p on p.id=m.posting_id join posting_extracts e on e.posting_id=m.posting_id where m.user_id=$1 and m.delivered_at is not null`, [row.id])).rows;
    const { groups, ctx, hidden } = sheetMod.visibleGroups(all, { crit, preferred: preferredGeos(crit), candYoe: candidateYoe(prof.resume_text, ParsedProfile.parse(prof.parsed_profile)), now: new Date() });
    const pj = { ...sheetMod.JOBS_SPEC, title: "_preview_jobs" }, pd = { ...sheetMod.DETAILS_SPEC, title: "_preview_details" };
    await api.ensureTab(row.sheet_id, pj);
    const gid = await api.ensureTab(row.sheet_id, pd);
    const built = sheetMod.buildSheetRows(groups, ctx, gid);
    // simulated user edits / a closed job, only in the throwaway copy
    const demoStatus = ["Interested", "Applied", "Interviewing", "Pass"];
    built.jobs.forEach((r: string[], i: number) => { if (i % 4 === 1) r[sheetMod.J.status] = demoStatus[(i / 4 | 0) % 4]!; if (i === 2) r[sheetMod.J.notes] = "emailed hiring manager"; });
    await api.replaceAll(row.sheet_id, pj, built.jobs, { cellNotes: built.cellNotes }); await api.replaceAll(row.sheet_id, pd, built.blocks.rows, { headerRows: built.blocks.headerRows, spacerRows: built.blocks.spacerRows });
    const jobs = built.jobs, details = built.blocks.rows; void hidden;
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(new URL("out/review/", root).pathname, { recursive: true });
    try {
      writeFileSync(new URL("out/review/sheet-jobs.pdf", root).pathname, await api.exportPdf(row.sheet_id, "_preview_jobs"));
      writeFileSync(new URL("out/review/sheet-details.pdf", root).pathname, await api.exportPdf(row.sheet_id, "_preview_details"));
    } finally { await api.deleteTab(row.sheet_id, "_preview_jobs"); await api.deleteTab(row.sheet_id, "_preview_details"); }
    console.log({ jobRows: jobs.length, detailRows: details.length, tempTabsDeleted: true });
    if (flag("print")) for (const r of jobs) console.log([r[sheetMod.J.company], r[sheetMod.J.role], r[sheetMod.J.location], r[sheetMod.J.pay], String(r[sheetMod.J.match]).replace(/^=HYPERLINK\("[^"]*","([^"]*)"\)$/, "$1"), r[sheetMod.J.posted], r[sheetMod.J.missing]].join(" | "));
  } else if (cmd === "backfill-verify-sig") {
    // One-off after migration 0008: stamp matches verified before signatures existed, using the user's CURRENT profile version
    // and enabled categories (valid only while those haven't changed since verification). No model calls.
    const users = (await pool.query<{ id: string; email: string; pv: number; config: unknown }>("select u.id, u.email, p.version pv, c.config from users u join profiles p on p.user_id=u.id join criteria c on c.user_id=u.id")).rows;
    for (const u of users) {
      const sig = verifySignature(u.pv, CriteriaConfig.parse(u.config).categories);
      const r = await pool.query("update matches set verify_sig=$2 where user_id=$1 and verify_sig is null and profile_version=$3", [u.id, sig, u.pv]);
      console.log(u.email, "stamped", r.rowCount);
    }
  } else if (cmd === "report") {
    const { buildReport } = await import("./report.js");
    const sheets = process.env.GOOGLE_SERVICE_ACCOUNT_JSON ? await googleSheetsApi(process.env.GOOGLE_SERVICE_ACCOUNT_JSON) : null;
    console.log(JSON.stringify(await buildReport(pool, { sinceHours: opt("since-hours") ? Number(opt("since-hours")) : undefined, sheets }), null, 2));
  } else if (cmd === "match") {
    // live matching only (no ingest/extract): verifies postings not yet verified for the user's current profile + criteria versions (<= verify_cap)
    const { users } = loadManifest(root);
    for (const u of users.filter((x) => x.status !== "paused" && (!opt("only") || opt("only")!.split(",").includes(x.key)))) {
      const r = await dryRunUser(pool, u.email, { verifier: flag("sync") ? anthropicVerifier() : async () => { throw new Error("sync verifier unused"); }, syncBelow: flag("sync") ? 1e9 : undefined, concurrency: opt("concurrency") ? Number(opt("concurrency")) : undefined, outRoot: "/dev/null", label: u.key, live: true, batchVerifier: anthropicBatchVerifier(anthropicBatchApi(), undefined, { pollMs: 15_000 }), embedder: embedderFromEnv(), capOverride: opt("verify-cap") ? Number(opt("verify-cap")) : undefined, maxCostUsd: opt("max-cost") ? Number(opt("max-cost")) : undefined });
      console.log(u.key, JSON.stringify((r.report as { funnel: unknown; tokens_and_cost: unknown }).funnel), JSON.stringify((r.report as { tokens_and_cost: unknown }).tokens_and_cost));
    }
  } else if (cmd === "recheck-categories") {
    // after a category's wording changed (--old-sig = verifySignature before the edit, printed by --old-sig=print). Estimate unless --apply.
    const { users } = loadManifest(root);
    for (const u of users.filter((x) => opt("only")?.split(",").includes(x.key))) {
      if (opt("old-sig") === "print") {
        const r = (await pool.query<{ config: unknown; version: number; pv: number }>("select c.config, c.version, p.version pv from users x join criteria c on c.user_id=x.id join profiles p on p.user_id=x.id where x.email=$1", [u.email])).rows[0]!;
        console.log(u.key, JSON.stringify({ sig: verifySignature(r.pv, parseCriteria(r.config).categories), version: r.version }));
      } else {
        const r = await recheckCategories(pool, u.email, { oldSig: opt("old-sig")!, oldVersion: opt("old-version") ? Number(opt("old-version")) : undefined, category: opt("category"), caller: flag("apply") ? anthropicCategoryCaller() : undefined });
        console.log(u.key, JSON.stringify(r, null, 1));
      }
    }
  } else if (cmd === "reverify-estimate") {
    // How much it would cost to re-verify every current survivor with the stage-1 fields (category_fit / level_fit). No model calls, no spend, nothing written
    // except the zero-cost run records. Survivors already cached with the new fields are free. Per-verify cost is the measured mean of the ledger's last verify runs.
    const { users } = loadManifest(root);
    const perVerify = Number((await pool.query("select coalesce(sum(cost_usd)/nullif(sum(calls),0), 0.00085) c from (select cost_usd, calls from llm_ledger where purpose in ('verify','preview') and calls > 0 order by id desc limit 20) x").catch(() => ({ rows: [{ c: 0.00085 }] }))).rows[0].c) || 0.00085;
    let total = 0;
    for (const u of users.filter((x) => !opt("only") || opt("only")!.split(",").includes(x.key))) {
      const r = await dryRunUser(pool, u.email, { verifier: async () => { throw new Error("estimate only"); }, outRoot: "/dev/null", label: `estimate-${u.key}`, live: true, reverifyMissingFields: true, categoryOnly: flag("category-only"), maxCostUsd: 0, capOverride: 1e9 });
      const f = (r.report as { funnel: { verify_wanted: number; reused_from_cache: number; already_verified: number; category_only?: { count: number; tokensIn: number; tokensOut: number; none: number } } }).funnel;
      const co = f.category_only ?? { count: 0, tokensIn: 0, tokensOut: 0, none: 0 };
      const coCost = costUsd(VERIFY_MODEL, { input: co.tokensIn, output: co.tokensOut }, { batch: false });
      const cost = f.verify_wanted * perVerify + coCost; total += cost;
      if (flag("category-only")) console.log(u.key, "category-only:", JSON.stringify({ calls: co.count, skipped_other: co.none, input_tokens: co.tokensIn, est_cost_usd: Number(coCost.toFixed(3)) }), "| full verify calls:", f.verify_wanted);
      console.log(u.key, JSON.stringify({ to_verify: f.verify_wanted, reused_from_cache: f.reused_from_cache, already_verified_with_new_fields: f.already_verified, est_cost_usd: Number(cost.toFixed(3)) }));
    }
    console.log(JSON.stringify({ per_verify_usd: Number(perVerify.toFixed(5)), total_est_usd: Number(total.toFixed(3)), note: "survivors only (hard filters + category tags), no verify_cap applied" }));
  } else if (cmd === "reset-delivery") {
    // back to "never emailed" (every field the digest selection reads) + a skipped row for today's local date so no catch-up send; Sheet rows are left alone
    const { resetDelivery } = await import("./reset.js");
    const { users } = loadManifest(root);
    for (const u of users.filter((x) => x.key === opt("user"))) console.log(u.email, await resetDelivery(pool, u.email));
    if (!opt("user")) console.error("usage: reset-delivery --user=<key>");
  } else if (cmd === "supply-report") {
    // SQL only: the eligible pool by category now, and new eligible postings per day for the last 14 days
    const { supplyReport } = await import("./supply.js");
    const { users } = loadManifest(root);
    for (const u of users.filter((x) => !opt("user") || x.key === opt("user"))) {
      const r = await supplyReport(pool, u.email, Number(opt("days") ?? 14));
      console.log(`\n== ${u.email}: ${r.total} eligible now`); console.table(r.pool); console.table(r.perDay);
    }
  } else if (cmd === "daily-done") {
    // exit 0 = a daily run already completed, so the backup cron can skip
    const { dailyAlreadyCompleted } = await import("./daily.js");
    const done = await dailyAlreadyCompleted(pool);
    console.log(done ? "daily run already completed" : "no completed daily run");
    process.exitCode = done ? 0 : 3;
  } else if (cmd === "daily" || cmd === "deliver" || cmd === "alert-test") {
    const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is not set`); return v; };
    const { mailer: live, provider, from } = mailerFromEnv(process.env);          // MAIL_PROVIDER=smtp (Gmail, default) | resend
    const alert = makeAlerter(dry ? null : live, { to: process.env.ALERT_TO || process.env.SMTP_USER, from });
    const only = opt("only")?.split(",");
    if (cmd === "alert-test") { await alert(opt("subject") ?? "alert test", opt("message") ?? "this is a test alert"); }
    else if (cmd === "daily") {
      const adz = process.env.ADZUNA_APP_ID && process.env.ADZUNA_APP_KEY ? { appId: process.env.ADZUNA_APP_ID, appKey: process.env.ADZUNA_APP_KEY } : undefined;
      const pf = (await loadPrefilter(pool, noiseWords())).filter;
      const rep = await runDaily(pool, {
        verifier: anthropicVerifier(),
        alert, dryRun: dry, only, contactName: process.env.OPERATOR_NAME, embedder: embedderFromEnv(), capUsdPerDay: Number(opt("cap-usd-per-day") ?? process.env.CAP_USD_PER_DAY ?? DEFAULT_DAILY_CAP_USD), usdPerUser: process.env.CAP_USD_PER_USER ? Number(process.env.CAP_USD_PER_USER) : undefined,
        ingest: { adzuna: adz, userAgent: `job-radar/2.0 (contact: ${process.env.ALERT_TO ?? "unset"})`, keepDescription: (p) => pf({ title: p.title, location: p.location, company: p.company }).keep },
        extract: { batchApi: anthropicBatchApi(), system: extractSystem(), extractor: anthropicExtractor(extractSystem()), prefilter: pf, pollMs: 30_000 },
        batchVerifier: anthropicBatchVerifier(anthropicBatchApi(), undefined, { pollMs: 30_000 }),
      });
      console.log(JSON.stringify({ ...rep, ingest: rep.ingest?.map((s) => ({ source: s.source, ok: s.ok, inserted: s.inserted, closed: s.closed })).filter((s) => !s.ok || s.inserted || s.closed), extract: rep.extract && { ...rep.extract, failures: undefined } }, null, 1));
      if (rep.failures.length) process.exitCode = 1;
    } else {
      const sheet = !dry && process.env.GOOGLE_SERVICE_ACCOUNT_JSON ? makeSheetSync(await googleSheetsApi(process.env.GOOGLE_SERVICE_ACCOUNT_JSON), (cfg) => preferredGeos(parseCriteria(cfg))) : null;
      const deps: import("./deliver.js").DeliverDeps = {
        mailer: dry ? fileMailer(new URL("out/deliver/", root).pathname) : (live ?? (() => { throw new Error(provider === "resend" ? "RESEND_API_KEY is not set" : "SMTP_USER / SMTP_APP_PASSWORD are not set"); })()), alert, now: opt("now") ? new Date(opt("now")!) : new Date(), only,
        from, unsubBase: dry ? "https://example.invalid/unsubscribe" : process.env.UNSUBSCRIBE_BASE_URL || null, unsubSecret: dry ? "dry-run" : process.env.UNSUBSCRIBE_SECRET, unsubMailto: process.env.ALERT_TO || process.env.SMTP_USER,
        contactName: process.env.OPERATOR_NAME, sheet,
        redirect: process.env.DELIVERY_REDIRECT ? Object.fromEntries(process.env.DELIVERY_REDIRECT.split(",").map((p) => p.split("=") as [string, string])) : undefined,
      };
      // dry run: everything happens inside a transaction that is rolled back — files are written, nothing is sent or recorded
      const out = dry ? await withTx(pool, async (c) => {
        if (flag("seed-rules")) {      // preview only: apply the seed criteria/profile data inside this rolled-back transaction, never persisted
          const { users, read } = loadManifest(root);
          for (const u of users) {
            await (c as unknown as typeof pool).query("update criteria set config=$2 where user_id=(select id from users where email=$1)", [u.email, JSON.parse(read(u.criteria))]);
            deps.parsedProfileOverride = { ...(deps.parsedProfileOverride ?? {}), [u.email]: u.parsed_profile };
          }
        }
        return deliverDue(c as unknown as typeof pool, deps);
      }, { rollback: true }) : await deliverDue(pool, deps);
      console.log(JSON.stringify(out, null, 1));
      if (out.some((o) => o.outcome === "failed")) process.exitCode = 1;
    }
  } else if (cmd === "create-invite") {
    const email = args[1]?.includes("@") ? args[1] : undefined;
    const url = opt("url") ?? process.env.WEB_URL;
    if (!email || !url) throw new Error("usage: create-invite <email> --url=https://your-site [--no-email]   (or set WEB_URL)");
    const { createInvite, sendInvite, INVITE_DAYS } = await import("./invite.js");
    const r = await createInvite(pool, email, url);
    console.log(`Invite for ${email}: single use, expires in ${INVITE_DAYS} days (${r.expires.toISOString()}). ${r.users} of ${r.max} places taken.`);
    const { mailer, from } = mailerFromEnv(process.env);
    if (flag("no-email") || !mailer) console.log(`Nothing was emailed${flag("no-email") ? "" : " (mail is not configured)"}. Send them this link yourself:\n${r.link}`);
    else {
      try { const { id } = await sendInvite(mailer, { from, to: email, link: r.link, expires: r.expires }); console.log(`Emailed to ${email} (message id ${id}).`); }
      catch (e) { console.error(`The email failed: ${(e as Error).message}\nSend them this link yourself:\n${r.link}`); process.exitCode = 1; }
    }
  } else if (cmd === "user-cap") {
    const { userCap } = await import("./invite.js");
    console.log(await userCap(pool, opt("limit") ? Number(opt("limit")) : undefined));
  } else if (cmd === "first-matches") {
    // new users' first grading and digest; started by the database when someone finishes onboarding
    const { runFirstMatches } = await import("./first-matches.js");
    const { mailer: live, from } = mailerFromEnv(process.env);
    if (!live) throw new Error("mail is not configured");
    const results = await runFirstMatches(pool, {
      verifier: anthropicVerifier(), capUsd: opt("max-cost") ? Number(opt("max-cost")) : process.env.FIRST_MATCH_CAP_USD ? Number(process.env.FIRST_MATCH_CAP_USD) : undefined,
      deliver: { mailer: live, alert: makeAlerter(live, { to: process.env.ALERT_TO || process.env.SMTP_USER, from }), now: new Date(), from, unsubBase: process.env.UNSUBSCRIBE_BASE_URL || null, unsubSecret: process.env.UNSUBSCRIBE_SECRET, unsubMailto: process.env.ALERT_TO || process.env.SMTP_USER, contactName: process.env.OPERATOR_NAME, sheet: null },
    });
    console.log(results.map(({ email: _email, ...r }) => r));       // no addresses in logs
    if (results.some((r) => !r.ok)) process.exitCode = 1;
  } else if (cmd === "spend") {
    // llm_ledger summary: spent today vs the cap, and the last N days by purpose
    const cap = Number(opt("cap-usd-per-day") ?? process.env.CAP_USD_PER_DAY ?? DEFAULT_DAILY_CAP_USD);
    console.log(`today: $${(await spentToday(pool)).toFixed(3)} of $${cap.toFixed(2)} cap`);
    console.table((await spendByPurpose(pool, Number(opt("days") ?? 7))).map((r) => ({ ...r, cost: Number(r.cost.toFixed(4)) })));
  } else if (cmd === "reconcile") {
    console.log(await reconcileAggregators(pool));
  } else if (cmd === "estimate-extract" || cmd === "prefilter-report") {
    const pf = flag("no-prefilter") ? undefined : (await loadPrefilter(pool, noiseWords(), { includePaused: flag("include-paused") })).filter;
    const sel = await selectPending(pool, { sources: opt("source")?.split(","), prefilter: pf });
    if (cmd === "prefilter-report") console.log({ pendingConsidered: sel.considered, wouldExtract: sel.rows.length, skippedByPrefilter: sel.skipped });
    else console.log({ ...estimateCost(sel.rows, extractSystem().length, { batch: flag("batch") }), considered: sel.considered, skippedByPrefilter: sel.skipped });
  } else if (cmd === "extract") {
    const pf = flag("no-prefilter") ? undefined : (await loadPrefilter(pool, noiseWords())).filter;
    const common = { dryRun: flag("dry-run"), limit: opt("limit") ? Number(opt("limit")) : undefined, sources: opt("source")?.split(","), prefilter: pf, confirmLarge: flag("confirm-large") };
    // an explicit --confirm-large run is a one-time job (logged, outside the daily cap); anything else counts toward the cap
    const st = await withSpend({ oneTime: flag("confirm-large"), note: flag("confirm-large") ? "manual extract --confirm-large" : undefined }, () => flag("batch") || opt("resume-batch")
      ? runExtractBatch(pool, { ...common, batchApi: anthropicBatchApi(), system: extractSystem(), resumeBatchIds: opt("resume-batch")?.split(","), pollMs: 20_000 })
      : runExtract(pool, { ...common, extractor: anthropicExtractor(extractSystem()), system: extractSystem(), maxCostUsd: Number(opt("max-cost") ?? 5), concurrency: Number(opt("concurrency") ?? 8) }));
    const { failures, ...rest } = st;
    console.log({ ...rest, costUsd: Number(st.costUsd.toFixed(4)) });
    if (failures.length) console.log("failures (first 10):", failures.slice(0, 10));
  } else {
    console.error("usage: cli.ts seed-sources | seed-users | ingest | prefilter-report | estimate-extract [--batch] | extract [--batch] [--limit=N] [--source=k,k] [--max-cost=5] [--confirm-large] [--dry-run]");
    process.exitCode = 2;
  }
} finally {
  if (cmd && egress.total > 0 && cmd !== "alert-test") {
    const { mailer: m, from: f } = mailerFromEnv(process.env);
    if (!dry) await recordEgress(pool, cmd === "daily" || cmd === "deliver" ? cmd : `tool:${cmd}`, m ? makeAlerter(m, { to: process.env.ALERT_TO || process.env.SMTP_USER, from: f }) : null)
      .then((r) => console.error(`[egress] ${cmd}: ${r.runMb} MB this run${r.cycleMb != null ? `, ${r.cycleMb} MB this billing cycle` : ""}`)).catch(() => {});
  }
  await pool.end();
}
