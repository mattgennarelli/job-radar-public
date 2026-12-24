import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { Http, HttpError } from "@job-radar/core";

// Probe candidate slugs against Greenhouse -> Ashby -> Lever; first hit (>=1 job) wins.
// Flags probable wrong-company collisions (e.g. "sterling" -> Sterling Brands).

export interface Hit { slug: string; type: "greenhouse" | "ashby" | "lever"; jobs: number; boardName: string | null; flag: string | null }
export interface Probe { hits: Hit[]; misses: string[]; emptyBoards: { slug: string; type: string }[]; errors: { slug: string; error: string }[] }

/** Hand-reviewed wrong-company collisions live in data (data/slug_exclusions.txt: "slug  reason"), not in code. */
export function parseExclusions(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) { const m = line.match(/^\s*([^\s#]+)\s+(.*)$/); if (m) out[m[1]!] = m[2]!; }
  return out;
}

export function parseCandidates(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().startsWith("#")) continue;
    for (const t of line.split(/\s+/)) if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const stem = (slug: string) => norm(slug).replace(/(inc|io|hq|labs|ai)$/g, "") || norm(slug);

function collisionFlag(slug: string, boardName: string | null, sample: string): string | null {
  const s = stem(slug);
  if (boardName) {
    const n = norm(boardName);
    if (n.includes(s) || s.includes(n)) return null;
    return `board name "${boardName}" does not match slug`;
  }
  return norm(sample).includes(s) ? null : "slug not mentioned in sample posting text (company unverifiable)";
}

async function tryJson(http: Http, url: string): Promise<any | null> {
  try { return await http.getJson(url); }
  catch (e) { if (e instanceof HttpError && e.status >= 400 && e.status < 500) return null; throw e; }
}

export async function probeSlug(slug: string, https: { gh: Http; ab: Http; lv: Http }): Promise<{ hit?: Hit; empty?: string }> {
  let empty: string | undefined;
  const gh = await tryJson(https.gh, `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`);
  if (gh && Array.isArray(gh.jobs)) {
    if (gh.jobs.length > 0) {
      const meta = await tryJson(https.gh, `https://boards-api.greenhouse.io/v1/boards/${slug}`);
      const name: string | null = meta?.name ?? gh.jobs[0]?.company_name ?? null;
      const sample = gh.jobs.slice(0, 5).map((j: any) => `${j.title} ${j.content ?? ""}`).join(" ");
      return { hit: { slug, type: "greenhouse", jobs: gh.jobs.length, boardName: name, flag: collisionFlag(slug, name, sample) } };
    }
    empty = "greenhouse";
  }
  const ab = await tryJson(https.ab, `https://api.ashbyhq.com/posting-api/job-board/${slug}`);
  if (ab && Array.isArray(ab.jobs)) {
    if (ab.jobs.length > 0) {
      const sample = ab.jobs.slice(0, 5).map((j: any) => `${j.title} ${j.descriptionPlain ?? ""} ${j.jobUrl ?? ""}`).join(" ");
      return { hit: { slug, type: "ashby", jobs: ab.jobs.length, boardName: null, flag: collisionFlag(slug, null, sample) } };
    }
    empty ??= "ashby";
  }
  const lv = await tryJson(https.lv, `https://api.lever.co/v0/postings/${slug}?mode=json`);
  if (Array.isArray(lv)) {
    if (lv.length > 0) {
      const sample = lv.slice(0, 5).map((j: any) => `${j.text} ${j.descriptionPlain ?? ""} ${j.hostedUrl ?? ""}`).join(" ");
      return { hit: { slug, type: "lever", jobs: lv.length, boardName: null, flag: collisionFlag(slug, null, sample) } };
    }
    empty ??= "lever";
  }
  return { empty };
}

export async function probeAll(slugs: string[], opts: { userAgent?: string; concurrency?: number } = {}): Promise<Probe> {
  const mk = () => new Http({ userAgent: opts.userAgent, delayMs: 250 });
  const https = { gh: mk(), ab: mk(), lv: mk() };
  const res: Probe = { hits: [], misses: [], emptyBoards: [], errors: [] };
  let i = 0;
  await Promise.all(Array.from({ length: opts.concurrency ?? 3 }, async () => {
    while (i < slugs.length) {
      const slug = slugs[i++]!;
      try {
        const r = await probeSlug(slug, https);
        if (r.hit) res.hits.push(r.hit);
        else if (r.empty) res.emptyBoards.push({ slug, type: r.empty });
        else res.misses.push(slug);
      } catch (e) { res.errors.push({ slug, error: (e as Error).message }); }
    }
  }));
  const order = new Map(slugs.map((s, k) => [s, k]));
  res.hits.sort((a, b) => order.get(a.slug)! - order.get(b.slug)!);
  return res;
}

const titleCase = (s: string) => s.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

/** YAML for hits, unflagged only (flagged ones need a human decision). Same schema as sources.yaml. */
export function toYaml(hits: Hit[], opts: { tags: string[]; exclusions?: Record<string, string> }): string {
  const rows = (type: Hit["type"]) => hits.filter((h) => h.type === type && !h.flag && !(h.slug in (opts.exclusions ?? {}))).map((h) => {
    const tags = `[${opts.tags.join(", ")}]`;
    const name = (h.boardName ?? titleCase(h.slug)).replace(/[,:#{}\[\]]/g, " ").trim();
    const k = type === "greenhouse" ? "token" : "slug";
    return `  - {name: ${name}, ${k}: ${h.slug}, tags: ${tags}, verified: true}   # ${h.jobs} jobs`;
  });
  const sect = (t: Hit["type"]) => { const r = rows(t); return r.length ? `${t}:\n${r.join("\n")}\n` : ""; };
  return `# Generated by \`pnpm probe-slugs\` from data/ai_slug_candidates.txt — live probes, first hit wins (Greenhouse -> Ashby -> Lever).\n# Flagged collisions are NOT included; see out/slug_probe.json.\n${sect("greenhouse")}\n${sect("ashby")}\n${sect("lever")}`;
}

if (process.argv[1]?.endsWith("probe-slugs.ts")) {
  const root = new URL("../../../", import.meta.url);
  try { process.loadEnvFile(new URL(".env", root)); } catch { /* optional */ }
  const slugs = parseCandidates(readFileSync(new URL("data/ai_slug_candidates.txt", root), "utf8"));
  console.log(`probing ${slugs.length} unique slugs…`);
  const r = await probeAll(slugs, { userAgent: `job-radar/2.0 (contact: ${process.env.ALERT_TO ?? "unset"})` });
  mkdirSync(new URL("out/", root), { recursive: true });
  writeFileSync(new URL("out/slug_probe.json", root), JSON.stringify(r, null, 2));
  const exclusions = (() => { try { return parseExclusions(readFileSync(new URL("data/slug_exclusions.txt", root), "utf8")); } catch { return {}; } })();
  writeFileSync(new URL("data/sources.ai-startup.yaml", root), toYaml(r.hits, { tags: (process.env.PROBE_TAGS ?? "ai-startup").split(","), exclusions }));
  const flagged = r.hits.filter((h) => h.flag);
  const by = (t: string) => r.hits.filter((h) => h.type === t).length;
  console.log(`hits ${r.hits.length} (greenhouse ${by("greenhouse")}, ashby ${by("ashby")}, lever ${by("lever")}); flagged ${flagged.length}; empty boards ${r.emptyBoards.length}; misses ${r.misses.length}; errors ${r.errors.length}`);
  for (const f of flagged) console.log(`  FLAG ${f.slug} (${f.type}, ${f.jobs} jobs): ${f.flag}`);
  for (const e of r.errors) console.log(`  ERR ${e.slug}: ${e.error}`);
}
