import { parseCriteria } from "./metros.js";
import { applyHardFilters, candidateYoe, CriteriaConfig, effectiveTags, ParsedProfile, type PostingFacts } from "@job-radar/core";
import type pg from "pg";
import { slimFacts } from "./db.js";

/**
 * Descriptions are only needed for postings someone could be shown or verified on. For an OPEN posting that is neither (a) a survivor for any user
 * (hard filters + category tag overlap, active AND paused users) nor (b) already a real match (verified into a category other than "other"),
 * the description is dropped: the extract stays, the URL stays, and `feed_meta.pruned` records that it can be re-fetched on demand (hydrate.ts).
 */
export async function pruneDescriptions(pool: pg.Pool, opts: { dryRun?: boolean; /** pre-extract filter: an unextracted posting it keeps is pending extraction and keeps its text */ prefilter?: (p: { title: string; location: string | null; company: string }) => { keep: boolean } } = {}): Promise<{ open: number; kept: number; pruned: number; bytesFreed: number; unextractedPruned: number }> {
  const users = (await pool.query<{ config: unknown; resume_text: string; parsed_profile: unknown }>("select c.config, p.resume_text, p.parsed_profile from users u join criteria c on c.user_id=u.id join profiles p on p.user_id=u.id")).rows
    .map((u) => { const crit = parseCriteria(u.config); return { crit, resume: u.resume_text, yoe: candidateYoe(u.resume_text, ParsedProfile.parse(u.parsed_profile)), tags: new Set(crit.categories.filter((c) => c.enabled).flatMap((c) => c.function_tags)) }; });
  const matched = new Set((await pool.query<{ id: string }>("select distinct posting_id id from matches where verify_result is not null and verify_result->>'category' <> 'other'")).rows.map((r) => r.id));
  const rows = (await pool.query<{ id: string; company: string; title: string; location: string | null; facts: PostingFacts | null; has: boolean; pruned: boolean; bytes: number }>(
    `select p.id, p.company, p.title, p.location, ${slimFacts("e")} facts, p.description is not null has, coalesce((p.feed_meta->>'pruned')::boolean, false) pruned, coalesce(pg_column_size(p.description),0) bytes
       from postings p left join posting_extracts e on e.posting_id=p.id where p.closed_at is null and p.description is not null`   /* only text that exists can be pruned */)).rows;
  const drop: string[] = []; let kept = 0, bytes = 0, unextracted = 0;
  for (const r of rows) {
    let keep = matched.has(r.id) || (!r.facts && !!opts.prefilter?.({ title: r.title, location: r.location, company: r.company }).keep);
    if (!keep && r.facts) {
      const facts = { ...r.facts, function_tags: effectiveTags(r.title, r.facts.function_tags ?? []) };
      keep = users.some((u) => facts.function_tags.some((t) => u.tags.has(t)) && applyHardFilters(u.crit.hard, { title: r.title, company: r.company, facts }, { candidateYoe: u.yoe, resumeText: u.resume }).pass);
    }
    if (keep) { kept++; continue; }
    if (!r.facts) unextracted++;                            // never extracted = failed the pre-extract filter for every user
    if (r.has) { drop.push(r.id); bytes += r.bytes; }
  }
  if (!opts.dryRun) for (let i = 0; i < drop.length; i += 2000)
    await pool.query("update postings set description = null, detail_cached_at = null, feed_meta = feed_meta || '{\"pruned\": true}'::jsonb where id = any($1)", [drop.slice(i, i + 2000)]);
  return { open: rows.length, kept, pruned: drop.length, bytesFreed: bytes, unextractedPruned: unextracted };
}
