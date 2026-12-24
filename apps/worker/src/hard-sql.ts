import { titleGated, type CriteriaConfig, phrasePatterns } from "@job-radar/core";

/**
 * The hard filters that can be decided from posting columns + extracted facts, as a SQL WHERE fragment, so only candidate rows leave the database.
 * Every condition is a SUPERSET of what `applyHardFilters` + the tag overlap would pass (never cuts a row the JS path keeps); the JS path still runs on the
 * rows that come back, so flags, cut reasons for the rest and every judgment call stay in one place (core/filters.ts).
 * Pushed down: company block, title exclude, employment type, seniority excluded, workplace, location (+ excluded), deadline passed (3-day margin),
 * stated years (too high / gap), seniority-implied years (only when the user has no Senior Associate exemption), max age (ISO posted dates only), category tags.
 * Left to JS (title regexes / pay / language): title-implied years, pay floor, language in title.
 *
 * `p` = postings, `e` = posting_extracts. Returns { inner, outer, params }: `inner` filters before the years regex runs, `outer` uses the derived yoe_text column `yt`.
 */
export interface HardSql { inner: string; outer: string; params: unknown[] }

const lc = (s: string | undefined) => (s ?? "").trim().toLowerCase();
const IMPLIED_YOE_SQL = "case (facts->>'seniority') when 'senior_ic' then 4 when 'staff_principal_ic' then 7 when 'manager' then 5 when 'vp' then 8 when 'director' then 8 when 'md_partner' then 8 end";
// title keywords that force a function tag (core/tags.ts); kept loose on purpose
const TITLE_TAG_RE = "(deployed engineer|forward[ -]+deployed|solutions? engineer|deployment strategist|customer engineer|biz[ -]?ops|business operations|strategy.{0,6}operations|strategic (operations|initiatives)|business strategy|chief of staff|founder|special projects|product (manager|management))";

export function hardSql(crit: Pick<CriteriaConfig, "hard" | "rank" | "match" | "categories">, o: { candidateYoe: number | null; cats: { function_tags: string[]; tags_source?: "manual" | "derived"; title_include?: string[] }[]; tagFilter: boolean; skip?: string[] }): HardSql {
  const h = crit.hard; const params: unknown[] = [];
  const P = (v: unknown) => { params.push(v); return `$${params.length}`; };
  const skip = new Set(o.skip ?? []); let grp = "";
  const inner = { push: (x: string) => { if (!skip.has(grp)) arr.push(x); } }; const arr: string[] = [];
  const f = "e.facts";

  grp = "block";
  for (const x of phrasePatterns(h.company_block)) inner.push(`p.company !~* ${P(x)}`);
  for (const x of phrasePatterns(h.title_exclude)) inner.push(`p.title !~* ${P(x)}`);
  grp = "emp";
  inner.push(`(coalesce(${f}->>'employment_type','unknown') = 'unknown' or ${f}->>'employment_type' = any(${P(h.employment_types)}::text[]))`);
  if (h.seniority_excluded.length) inner.push(`not (coalesce(${f}->>'seniority','') = any(${P(h.seniority_excluded)}::text[]))`);
  inner.push(`(coalesce(${f}->>'workplace','unknown') = 'unknown' or ${f}->>'workplace' = any(${P(h.workplace_allowed)}::text[]))`);

  grp = "loc";
  // ---- location ----
  const real = (l: string) => `(coalesce(${l}->>'city','') <> '' or coalesce(${l}->>'state','') <> '' or coalesce(${l}->>'country','') <> '')`;
  const geoSql = (l: string, g: { city?: string; state?: string; country?: string }): string => {
    if (!g.city && !g.state && !g.country) return "false";
    const parts: string[] = [];
    if (g.city) parts.push(`lower(btrim(coalesce(${l}->>'city',''))) = ${P(lc(g.city))}`);
    if (g.state) parts.push(`((coalesce(${l}->>'state','') <> '' and lower(btrim(${l}->>'state')) = ${P(lc(g.state))}) or (coalesce(${l}->>'state','') = '' and ${g.city ? "true" : "false"}))`);
    if (g.country) parts.push(`(coalesce(${l}->>'country','') = '' or lower(btrim(${l}->>'country')) = ${P(lc(g.country))})`);
    return `(${parts.join(" and ")})`;
  };
  const locs = `jsonb_array_elements(case when jsonb_typeof(${f}->'locations') = 'array' then ${f}->'locations' else '[]'::jsonb end)`;
  const hasReal = `exists (select 1 from ${locs} l where ${real("l")})`;
  // built only where it is used: a parameter no condition mentions makes Postgres reject the whole query ("anywhere" with places listed)
  const anyLocal = () => `exists (select 1 from ${locs} l where ${real("l")} and (${h.locations.map((g) => geoSql("l", g)).join(" or ") || "false"}))`;
  if (h.location_mode === "local_only") {
    inner.push(`(${anyLocal()} or (not ${hasReal} and not (${f}->>'workplace' = 'remote' and coalesce(${f}->>'remote_scope','') <> 'tied_to_location')))`);
  } else if (h.location_mode === "local_or_remote_anywhere") {
    inner.push(`(not ${hasReal} or ${anyLocal()} or (${f}->>'workplace' = 'remote' and ${f}->>'remote_scope' in ('anywhere','country')))`);
  }
  if (h.locations_excluded?.length) {
    const ex = h.locations_excluded;
    inner.push(`(not ${hasReal} or exists (select 1 from ${locs} l where ${real("l")} and not (${ex.map((g) => geoSql("l", g)).join(" or ")})))`);
  }

  grp = "deadline";
  // ---- deadline passed (string compare on YYYY-MM-DD; 3-day margin so a rolled-over bad date is never cut) ----
  inner.push(`(coalesce(${f}->>'deadline','') !~ '^\\d{4}-\\d{2}-\\d{2}$' or ${f}->>'deadline' >= to_char((now() at time zone 'utc') - interval '3 days', 'YYYY-MM-DD'))`);

  grp = "age";
  // ---- max age: only ISO posted dates, only when no live deadline keeps it open ----
  const maxAge = crit.rank.max_age_days ?? 180;
  inner.push(`(p.posted is null or p.posted !~ '^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|1\\d|2[0-8])' or (p.last_seen::date - substr(p.posted,1,10)::date) <= ${P(maxAge)}::int or (coalesce(${f}->>'deadline','') ~ '^\\d{4}-\\d{2}-\\d{2}$' and ${f}->>'deadline' >= to_char(now() at time zone 'utc', 'YYYY-MM-DD')))`);

  grp = "tags";
  // ---- category tags (any overlap, or a title that forces a tag) ----
  if (o.tagFilter) {
    const tags = [...new Set(o.cats.filter((c) => !titleGated(c)).flatMap((c) => c.function_tags))];
    // a title-gated category brings a row only when the title matches too, so a broad tag doesn't pull thousands of rows
    const gated = o.cats.filter(titleGated).map((c) => {
      const title = `p.title ~* ${P(c.title_include!.join("|"))}`;
      return c.function_tags.length ? `(${f}->'function_tags' ?| ${P(c.function_tags)}::text[] and ${title})` : title;
    });
    const any = [`${f}->'function_tags' ?| ${P(tags)}::text[]`, ...gated, `p.title ~* ${P(TITLE_TAG_RE)}`];
    inner.push(`(${any.join(" or ")})`);
  }

  // ---- experience: stated years (exact), seniority-implied years (when no Senior Associate exemption can apply) ----
  grp = "yoe";
  const outer: string[] = [];
  const stated = `greatest((facts->>'yoe_min')::numeric, (facts->>'yoe_text')::numeric)`;
  if (h.max_yoe_required != null) outer.push(`(${stated} is null or ${stated} <= ${P(h.max_yoe_required)})`);
  if (h.yoe_gap_cut != null && o.candidateYoe != null) {
    const gap = `${P(h.yoe_gap_cut + o.candidateYoe)}::numeric`;       // need.yoe - cand >= cut  <=>  need.yoe >= cut + cand
    const impliedOk = !h.levels_requested?.includes("senior_associate");
    outer.push(`(case when ${stated} is not null then ${stated} < ${gap} else ${impliedOk ? `coalesce((${IMPLIED_YOE_SQL})::numeric, 0) < ${gap}` : "true"} end)`);
  }
  return { inner: arr.join("\n and ") || "true", outer: outer.join("\n and "), params };
}
