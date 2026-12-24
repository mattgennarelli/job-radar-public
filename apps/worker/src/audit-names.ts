import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dedupeKey } from "@job-radar/core";
import { connect } from "./db.js";
import { parse, stringify } from "yaml";

/** Names straight from the employer's own board (not the URL slug): Greenhouse board API `name`; Ashby / Lever page <title>. */
const clean = (n: string) => n.replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/\s+(Jobs|Careers|Job Board|Open Positions)$/i, "").replace(/,?\s+(Inc\.?|LLC|Ltd\.?|Corp\.?|Corporation|Co\.)$/i, "").replace(/\s{2,}/g, " ").trim();
const norm = (n: string) => n.toLowerCase().replace(/[^a-z0-9]/g, "");
const get = async (url: string) => { const r = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (compatible; job-radar/2.0)" }, signal: AbortSignal.timeout(15000) }); return r.ok ? r : null; };

const NOISY = /partner|sandbox|\[old\]|testing|careers page|careers at|job board only|\+|\bfrom\b/i;
const lcs = (a: string, b: string) => { let best = 0; for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) { let k = 0; while (i + k < a.length && j + k < b.length && a[i + k] === b[j + k]) k++; best = Math.max(best, k); } return best; };
/** A feed name replaces ours only when it is clearly the same company written properly (slug artifacts, missing words), never a curated name or a noisy board title. */
export function saneChange(cur: string, canon: string): boolean {
  if (canon.length > 60 || NOISY.test(canon) || cur.includes("(")) return false;
  const a = norm(cur), b = norm(canon);
  return !!a && !!b && (cur.includes("%") || cur.includes(".") || a.includes(b) || b.includes(a) || lcs(a, b) >= Math.min(6, a.length, b.length));
}

export async function canonicalName(type: string, slug: string): Promise<string | null> {
  try {
    if (type === "greenhouse") { const r = await get(`https://boards-api.greenhouse.io/v1/boards/${slug}`); return r ? clean(((await r.json()) as { name?: string }).name ?? "") || null : null; }
    if (type === "ashby" || type === "lever") {
      const r = await get(type === "ashby" ? `https://jobs.ashbyhq.com/${slug}` : `https://jobs.lever.co/${slug}`);
      const t = r ? (await r.text()).match(/<title>([^<]*)<\/title>/i)?.[1] : null;
      return t ? clean(t) || null : null;
    }
  } catch { /* unreachable board: keep the current name */ }
  return null;
}

if (process.argv[1]?.endsWith("audit-names.ts")) {
  const write = process.argv.includes("--write");
  const pool = connect();
  const rows = (await pool.query<{ id: number; name: string; type: string; config: { name?: string; token?: string; slug?: string } }>("select id, name, type, config from sources where enabled and type in ('greenhouse','ashby','lever') order by id")).rows;
  const changes: { key: string; id: number; from: string; to: string }[] = [];
  let i = 0, checked = 0, unreachable = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (i < rows.length) {
      const r = rows[i++]!;
      const slug = decodeURIComponent(r.name.split(":")[1] ?? "");
      const raw = r.name.split(":")[1] ?? slug;
      const cur = r.config.name ?? "";
      const canon = await canonicalName(r.type, raw);
      if (!canon) { unreachable++; continue; }
      checked++;
      if (norm(canon) !== norm(cur) && saneChange(cur, canon)) changes.push({ key: r.name, id: r.id, from: cur, to: canon });
    }
  }));
  console.log(`checked ${checked}/${rows.length} sources (${unreachable} unreachable); names that differ from the feed's: ${changes.length}`);
  for (const c of changes.slice(0, 60)) console.log(`  ${c.key}: "${c.from}" -> "${c.to}"`);
  if (write && changes.length) {
    const file = new URL("../../../data/company_names.yaml", import.meta.url);
    const prev = existsSync(file) ? (parse(readFileSync(file, "utf8")) as { names?: Record<string, string> })?.names ?? {} : {};
    for (const c of changes) prev[c.key] = c.to;
    writeFileSync(file, `# Company display names taken from each employer's own board (audit-names.ts), applied over the yaml names at seed time\n${stringify({ names: prev })}`);
    let moved = 0;
    for (const c of changes) {
      await pool.query("update sources set config = jsonb_set(config, '{name}', to_jsonb($2::text)) where id=$1", [c.id, c.to]);
      const ps = (await pool.query<{ id: string; title: string; location: string | null }>("select id, title, location from postings where source_id=$1", [c.id])).rows;
      for (const p of ps) {
        try { await pool.query("update postings set company=$2, dedupe_key=$3 where id=$1", [p.id, c.to, dedupeKey(c.to, p.title, p.location)]); moved++; }
        catch { await pool.query("update postings set company=$2 where id=$1", [p.id, c.to]); moved++; }   // key collision: keep the old key, still fix the name
      }
    }
    console.log(`written: ${changes.length} sources renamed, ${moved} postings updated`);
  }
  await pool.end();
}
