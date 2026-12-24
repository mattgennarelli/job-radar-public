import { htmlToText, truncate } from "../text.js";
import { emptyResult, type FetchContext, type SourceConfig, type SourceResult } from "../types.js";

// Aggregator backstop. COMMERCIAL USE needs an Adzuna agreement before charging anyone.
// Salary filtering is NOT pushed to the API: that would drop postings with no stated pay (unknown must pass).
export interface AdzunaConfig extends SourceConfig {
  key: string; queries?: string[]; where?: string; wheres?: string[]; country?: string;
  /** Employers we can't read directly: one call per employer x place. `company` = Adzuna's own employer name (its filter rejects unknown names), else `phrase` searches the text; `match` keeps only that employer's results. */
  employers?: { name: string; company?: string; phrase?: string; match: string }[]; pages?: number; results_per_page?: number; max_days_old?: number;
  /** Hard cap on HTTP calls per run (paid-plan allowance). Default 12. */
  max_calls?: number;
}
export interface AdzunaCreds { appId: string; appKey: string }
interface AzJob {
  id: string | number; title: string; company?: { display_name?: string }; location?: { display_name?: string };
  redirect_url: string; created?: string; description?: string;
  salary_min?: number; salary_max?: number; salary_is_predicted?: string | number;
}

export const adzunaKey = (c: AdzunaConfig) => `adzuna:${c.key}`;

export async function fetchAdzuna(c: AdzunaConfig, ctx: FetchContext, creds: AdzunaCreds): Promise<SourceResult> {
  const key = adzunaKey(c);
  const res = emptyResult(key);
  const seen = new Map<string, AzJob>();
  const maxCalls = c.max_calls ?? 12;
  const wheres: (string | undefined)[] = c.wheres?.length ? c.wheres : [c.where];
  const plan = [
    ...(c.employers ?? []).flatMap((e) => wheres.map((where) => ({ where, employer: e, q: undefined as string | undefined }))),
    ...(c.queries ?? []).flatMap((q) => wheres.map((where) => ({ where, employer: undefined, q }))),
  ];
  // more searches than the daily allowance: take the next slice each day, so every one comes round
  const day = Math.floor((ctx.now ?? new Date()).getTime() / 86_400_000);
  const start = plan.length > maxCalls ? (day * maxCalls) % plan.length : 0;
  const today = Array.from({ length: Math.min(maxCalls, plan.length) }, (_, i) => plan[(start + i) % plan.length]!);
  if (plan.length > maxCalls) res.warnings.push(`call cap ${maxCalls}: ${plan.length - maxCalls} of ${plan.length} searches wait for another day`);
  const found = new Map<string, number>();
  let calls = 0, failures = 0, lastError = "";
  try {
    for (const step of today) {
      const label = step.employer?.name ?? step.q!;
      for (let page = 1; page <= (step.employer ? 1 : c.pages ?? 2); page++) {
        if (calls >= maxCalls) { if (!res.warnings.some((w) => w.startsWith("call cap"))) res.warnings.push(`call cap ${maxCalls} reached`); break; }
        calls++;
        const p = new URLSearchParams({
          app_id: creds.appId, app_key: creds.appKey,
          ...(step.q ? { what: step.q } : {}), ...(step.employer?.company ? { company: step.employer.company } : {}),
          ...(step.employer && !step.employer.company ? { what_phrase: step.employer.phrase ?? step.employer.name } : {}),
          ...(step.employer ? { sort_by: "date" } : {}),
          results_per_page: String(c.results_per_page ?? 50), max_days_old: String(c.max_days_old ?? 3),
          "content-type": "application/json",
        });
        if (step.where) p.set("where", step.where);
        let results: AzJob[];
        try {
          const d = await ctx.http.getJson<{ results?: AzJob[] }>(`https://api.adzuna.com/v1/api/jobs/${c.country ?? "us"}/search/${page}?${p}`);
          if (!Array.isArray(d?.results)) throw new Error("unexpected Adzuna response (no results array)");
          results = d.results;
        } catch (e) {                                          // one bad search doesn't lose the rest
          failures++; lastError = `${(e as Error).name}: ${(e as Error).message}`;
          res.warnings.push(`search "${label}" failed: ${(e as Error).message.slice(0, 80)}`);
          break;
        }
        const re = step.employer ? new RegExp(step.employer.match, "i") : null;
        for (const j of results) {
          if (re) {
            if (!re.test(j.company?.display_name?.trim() ?? "")) continue;
            j.company = { display_name: step.employer!.name };          // the name the rest of the system knows them by
            if (!seen.has(String(j.id))) found.set(label, (found.get(label) ?? 0) + 1);
          }
          if (re || !seen.has(String(j.id))) seen.set(String(j.id), j);
        }
        if (step.employer && !found.has(label)) found.set(label, 0);
        if (results.length < (c.results_per_page ?? 50)) break;
      }
    }
    if (calls && failures === calls) return { ...res, ok: false, error: lastError };
    res.scanned = seen.size;
    res.warnings.unshift(`adzuna calls used: ${calls}`, ...(found.size ? [`found per employer: ${[...found].map(([k, n]) => `${k} ${n}`).join(", ")}`] : []));
    res.postings = [...seen.values()].map((j) => {
      const feedMeta: Record<string, string | number | boolean | null> = {};
      const predicted = String(j.salary_is_predicted ?? "0") === "1";
      if (!predicted && j.salary_min != null && j.salary_max != null)      // predicted pay = unknown
        feedMeta.pay_text = `$${Math.round(j.salary_min).toLocaleString("en-US")}–$${Math.round(j.salary_max).toLocaleString("en-US")} per year`;
      return {
        id: `${key}:${j.id}`, company: j.company?.display_name?.trim() || "Unknown", title: htmlToText(j.title),
        location: j.location?.display_name?.trim() || null,
        url: j.redirect_url, posted: j.created ?? null,
        description: truncate(htmlToText(j.description)), viaAggregator: true, feedMeta,
      };
    });
    res.openIds = null;                                   // no reliable closed signal; ingest ages these out
  } catch (e) {
    return { ...res, ok: false, error: `${(e as Error).name}: ${(e as Error).message}` };
  }
  return res;
}
