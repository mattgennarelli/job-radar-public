/** Copy the rows delivery reads for every set-up user from the hosted database (read-only session) into a local one. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const pg = createRequire(`${process.cwd()}/package.json`)("pg") as typeof import("pg");
const line = readFileSync(process.env.ENV_FILE!, "utf8").split("\n").find((l) => l.startsWith("SUPABASE_DATABASE_URL="));
if (!line) throw new Error("SUPABASE_DATABASE_URL is not in .env");
const url = line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");

const hosted = new pg.Client({ connectionString: url, options: "-c default_transaction_read_only=on" });
const local = new pg.Client({ connectionString: process.env.SNAPSHOT_DB });
await hosted.connect();
await local.connect();
await hosted.query("set default_transaction_read_only = on");
await local.query("set session_replication_role = replica");

const USERS = "select u.id from users u where u.status in ('active','paused') and exists (select 1 from profiles p where p.user_id=u.id) and exists (select 1 from criteria c where c.user_id=u.id)";
const MATCHES = `m.user_id in (${USERS}) and m.verify_result is not null and (m.delivered_at is not null or (m.status in ('new','interested') and m.dismissed_at is null))`;
const POSTINGS = `select m.posting_id from matches m where ${MATCHES}`;
const tables: [string, string][] = [
  ["users", `id in (${USERS})`],
  ["profiles", `user_id in (${USERS})`],
  ["criteria", `user_id in (${USERS})`],
  ["sources", "true"],
  ["postings", `id in (${POSTINGS})`],
  ["posting_extracts", `posting_id in (${POSTINGS})`],
  ["digests", `user_id in (${USERS})`],
  ["matches", MATCHES.replaceAll("m.", "")],
  ["runs", `stage='match' and finished_at > now() - interval '30 hours'`],
];

// copy only what the selection looks at: no requirement quotes, and nothing bulky for matches kept only as delivery history
const ACTIVE = "t.status in ('new','interested') and t.dismissed_at is null";
const OPEN = `t.id in (select m.posting_id from matches m join postings p on p.id=m.posting_id where ${MATCHES} and m.status in ('new','interested') and m.dismissed_at is null and p.closed_at is null)`;
const ROW: Record<string, string> = {
  matches: `to_jsonb(t) || jsonb_build_object('verify_result', case when ${ACTIVE} then (t.verify_result - 'why_fit') || jsonb_build_object('requirements',
    coalesce((select jsonb_agg(r - 'lines' - 'note' - 'cited' order by i) from jsonb_array_elements(t.verify_result->'requirements') with ordinality q(r, i)), '[]'::jsonb)) else '{}'::jsonb end)`,
  postings: `to_jsonb(t) || jsonb_build_object('description', case when ${OPEN} then t.description end)`,
};

let bytes = 0;
for (const [table, where] of tables) {
  const rows = (await hosted.query<{ j: string }>(`select ((${ROW[table] ?? "to_jsonb(t)"}) - 'embedding')::text j from public.${table} t where ${where}`)).rows.map((r) => r.j);
  if (!rows.length) continue;
  bytes += rows.reduce((a, r) => a + r.length, 0);
  const have = new Set((await local.query<{ c: string }>("select column_name c from information_schema.columns where table_schema='public' and table_name=$1 and is_generated='NEVER'", [table])).rows.map((r) => r.c));
  const cols = Object.keys(JSON.parse(rows[0]!)).filter((c) => have.has(c)).map((c) => `"${c}"`).join(",");
  for (let i = 0; i < rows.length; i += 500)
    await local.query(`insert into public.${table} (${cols}) overriding system value select ${cols} from jsonb_populate_recordset(null::public.${table}, $1::jsonb)`, [`[${rows.slice(i, i + 500).join(",")}]`]);
}
// rows kept their ids: move each id sequence past them, or delivery's first insert collides
const seqs = await local.query<{ t: string; s: string }>(
  "select table_name t, pg_get_serial_sequence('public.' || table_name, column_name) s from information_schema.columns where table_schema='public' and column_name='id' and pg_get_serial_sequence('public.' || table_name, column_name) is not null");
for (const q of seqs.rows) await local.query(`select setval($1, (select coalesce(max(id), 0) + 1 from public.${q.t}), false)`, [q.s]);
console.log(`Snapshot: ${(bytes / 1e6).toFixed(1)} MB read from the hosted database (read-only session).`);

// Budget split: the new code gives each user an equal share of what is left after extraction. Would that ever have bound?
const { rows: [m] } = await hosted.query<{ extract: number; verify: number; total: number; calls: number }>(
  `select max(e)::float "extract", max(v)::float verify, max(t)::float total, max(c)::int calls from (
     select coalesce(sum(cost_usd) filter (where purpose='extract'), 0) e, coalesce(sum(cost_usd) filter (where purpose='verify'), 0) v, sum(cost_usd) t, coalesce(sum(calls) filter (where purpose='verify'), 0) c
       from llm_ledger where at > now() - interval '30 days' and not one_time group by (at at time zone 'America/New_York')::date) d`);
const caps = (await hosted.query<{ c: number | null }>(`select (config->'output'->>'verify_cap')::int c from criteria where user_id in (${USERS})`)).rows.map((r) => r.c);
console.log(`\nBudget split. Worst day of the last 30 for each: extraction $${m!.extract.toFixed(2)}, verification for everyone $${m!.verify.toFixed(2)} (${m!.calls} calls), all spend $${m!.total.toFixed(2)}, against a $1.00 cap.`);
console.log(`  Smallest per-user share under the new code after the worst extraction day: $${((1 - m!.extract) / caps.length).toFixed(2)}. verify_cap per user per run: ${caps.join(", ")}.`);

await hosted.end();
await local.end();
