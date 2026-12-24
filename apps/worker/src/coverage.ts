import { applyHardFilters, CriteriaConfig, enabledCategories, type PostingFacts } from "@job-radar/core";
import { readFileSync, writeFileSync } from "node:fs";
import type pg from "pg";

/** For a user: every open posting at the given sources whose listing mentions `place`, with its extract and the stage that cut it. */
export async function coverageAudit(pool: pg.Pool, email: string, sources: string[], place: string, outPath: string, verifiedJson?: string) {
  const u = (await pool.query<{ config: unknown }>("select c.config from users u join criteria c on c.user_id=u.id where u.email=$1", [email])).rows[0]!;
  const crit = CriteriaConfig.parse(u.config);
  const tags = new Set(enabledCategories(crit).flatMap((c) => c.function_tags));
  const verified = new Map<string, { category: string; fit: number; score: number | null }>();
  if (verifiedJson) for (const v of JSON.parse(readFileSync(verifiedJson, "utf8"))) verified.set(v.id, v);
  const rows = (await pool.query<{ id: string; source: string; title: string; location: string | null; facts: PostingFacts; company: string }>(
    `select p.id, s.name source, p.title, p.location, p.company, e.facts from postings p join sources s on s.id=p.source_id join posting_extracts e on e.posting_id=p.id
      where p.closed_at is null and s.name = any($1) and (p.location ilike $2 or e.facts->'locations' @> $3::jsonb)
      order by s.name, p.title`, [sources, `%${place}%`, JSON.stringify([{ city: place }])])).rows;
  const lines: string[] = ["source | title | seniority | yoe_min | emp | tags | stage / reason"];
  const stageCount: Record<string, number> = {};
  for (const r of rows) {
    const f = applyHardFilters(crit.hard, { title: r.title, company: r.company, facts: r.facts });
    let stage: string;
    if (!f.pass) stage = `CUT hard filter: ${f.reason}`;
    else if (!r.facts.function_tags.some((t) => tags.has(t))) stage = "CUT no category tag overlap";
    else {
      const v = verified.get(r.id);
      stage = v ? (v.category === "other" ? `CUT verify: category other (fit ${v.fit})` : `verified: ${v.category} fit ${v.fit} score ${v.score}${(!crit.rank.scoring && (v.score ?? 0) < (crit.output.min_score ?? 0)) ? " -> CUT below min_score" : ""}`) : "survived filters (not verified / beyond cap)";
    }
    stageCount[stage.split(":")[0] + (stage.startsWith("CUT hard") ? ":" + stage.split(": ")[1] : "")] = (stageCount[stage.split(":")[0] + (stage.startsWith("CUT hard") ? ":" + stage.split(": ")[1] : "")] ?? 0) + 1;
    lines.push(`${r.source.replace(/^(workday|greenhouse|paylocity):/, "")} | ${r.title.slice(0, 70)} | ${r.facts.seniority} | ${r.facts.yoe_min ?? "-"} | ${r.facts.employment_type} | ${r.facts.function_tags.join(",")} | ${stage}`);
  }
  writeFileSync(outPath, lines.join("\n"));
  return { rows: rows.length, stageCount, lines };
}
