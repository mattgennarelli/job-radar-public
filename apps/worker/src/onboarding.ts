import { applyHardFilters, buildPrefilter, candidateYoe, CriteriaConfig, effectiveTags, ParsedProfile, type PostingFacts } from "@job-radar/core";
import type pg from "pg";

export interface CoverageReport {
  openPostings: number; extracted: number; notYetExtracted: number; notYetExtractedWantedByCriteria: number;
  cuts: Record<string, number>; passedHardFilters: number;
  categories: { name: string; enabled: boolean; tags: number; matching: number; sample: string[] }[];
  survivors: number; estVerifyCostUsd: number;
}

/** Before anyone pays: what a user's criteria would find in the CURRENT pool, per category (no model calls, nothing stored). */
export async function coverageCheck(pool: pg.Pool, criteria: unknown, o: { resumeText?: string; parsedProfile?: unknown; noiseWords?: string[]; perVerifyUsd?: number } = {}): Promise<CoverageReport> {
  const crit = CriteriaConfig.parse(criteria);
  const yoe = o.resumeText ? candidateYoe(o.resumeText, ParsedProfile.parse(o.parsedProfile ?? {})) : null;
  const rows = (await pool.query<{ id: string; company: string; title: string; location: string | null; facts: PostingFacts | null }>(
    "select p.id, p.company, p.title, p.location, e.facts from postings p left join posting_extracts e on e.posting_id=p.id where p.closed_at is null")).rows;
  const pf = buildPrefilter([crit], o.noiseWords ?? []);
  const cats = crit.categories.map((c) => ({ c, tags: new Set(c.function_tags), n: 0, sample: [] as string[] }));
  const cuts: Record<string, number> = {};
  let extracted = 0, pending = 0, pendingWanted = 0, passed = 0; const surv = new Set<string>();
  for (const r of rows) {
    if (!r.facts) { pending++; if (pf({ title: r.title, location: r.location, company: r.company }).keep) pendingWanted++; continue; }
    extracted++;
    const facts = { ...r.facts, function_tags: effectiveTags(r.title, r.facts.function_tags ?? []) };
    const h = applyHardFilters(crit.hard, { title: r.title, company: r.company, facts }, { candidateYoe: yoe });
    if (!h.pass) { const k = (h as { reason?: string }).reason ?? "other"; cuts[k] = (cuts[k] ?? 0) + 1; continue; }
    passed++;
    for (const k of cats) if (k.c.enabled && facts.function_tags.some((t) => k.tags.has(t))) { k.n++; surv.add(r.id); if (k.sample.length < 3) k.sample.push(`${r.company} — ${r.title}`); }
  }
  return {
    openPostings: rows.length, extracted, notYetExtracted: pending, notYetExtractedWantedByCriteria: pendingWanted, cuts, passedHardFilters: passed,
    categories: cats.map((k) => ({ name: k.c.name, enabled: k.c.enabled, tags: k.tags.size, matching: k.n, sample: k.sample })),
    survivors: surv.size, estVerifyCostUsd: Number((surv.size * (o.perVerifyUsd ?? 0.0007)).toFixed(2)),
  };
}
