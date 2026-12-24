import { recordSpend } from "./ledger.js";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { buildSeniorityInput, costUsd, EXTRACT_MODEL, Seniority, SENIORITY_SYSTEM } from "@job-radar/core";
import type pg from "pg";
import { z } from "zod/v4";

/** Titles whose level words depend on function context (the enum gained senior_ic / staff_principal_ic). */
export const RECLASS_TITLE_RE = "\\m(senior|sr\\.?|staff|principal|lead|manager|head)\\M";

export type SeniorityCaller = (input: string) => Promise<{ seniority: unknown; usage: { input: number; output: number } }>;

export function anthropicSeniority(client = new Anthropic(), model = EXTRACT_MODEL): SeniorityCaller {
  return async (input) => {
    const r = await client.messages.create({
      model, max_tokens: 200, system: SENIORITY_SYSTEM, thinking: { type: "disabled" },
      output_config: { effort: "low", format: zodOutputFormat(z.object({ seniority: Seniority })) },
      messages: [{ role: "user", content: input }],
    });
    const t = r.content.find((b): b is Anthropic.TextBlock => b.type === "text");
    let seniority: unknown;
    try { seniority = t ? JSON.parse(t.text).seniority : undefined; } catch { /* leave undefined */ }
    return { seniority, usage: { input: r.usage.input_tokens, output: r.usage.output_tokens } };
  };
}

export async function reclassifySeniority(pool: pg.Pool, call: SeniorityCaller, opts: { concurrency?: number; dryRun?: boolean; model?: string } = {}) {
  const model = opts.model ?? EXTRACT_MODEL;
  const rows = (await pool.query<{ id: string; company: string; title: string; location: string | null; description: string | null; tags: string[]; old: string }>(
    `select p.id, p.company, p.title, p.location, p.description, e.facts->>'seniority' old,
            coalesce(array(select jsonb_array_elements_text(e.facts->'function_tags')), '{}') tags
       from postings p join posting_extracts e on e.posting_id = p.id
      where p.closed_at is null and p.title ~* $1`, [RECLASS_TITLE_RE])).rows;
  const st = { candidates: rows.length, changed: 0, failed: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, transitions: {} as Record<string, number> };
  if (opts.dryRun) return st;                                        // the candidates only: no model call, nothing written
  let i = 0;
  await Promise.all(Array.from({ length: opts.concurrency ?? 30 }, async () => {
    while (i < rows.length) {
      const p = rows[i++]!;
      try {
        const r = await call(buildSeniorityInput({ ...p, function_tags: p.tags }));
        st.inputTokens += r.usage.input; st.outputTokens += r.usage.output;
        const parsed = Seniority.safeParse(r.seniority);
        const next = parsed.success ? parsed.data : "unknown";
        if (!r.seniority) { st.failed++; continue; }
        if (next !== p.old) {
          st.changed++;
          const k = `${p.old}->${next}`; st.transitions[k] = (st.transitions[k] ?? 0) + 1;
          await pool.query("update posting_extracts set facts = jsonb_set(facts, '{seniority}', to_jsonb($2::text)) where posting_id = $1", [p.id, next]);
        }
      } catch { st.failed++; }
    }
  }));
  st.costUsd = costUsd(model, { input: st.inputTokens, output: st.outputTokens });
  await recordSpend(model, { input: st.inputTokens, output: st.outputTokens, calls: rows.length }, { purpose: "seniority", oneTime: true });
  await pool.query("insert into runs (stage, model, input_tokens, output_tokens, calls, stats, finished_at) values ('extract',$1,$2,$3,$4,$5,now())",
      [model, st.inputTokens, st.outputTokens, rows.length, { kind: "seniority_reclass", ...st }]);
  return st;
}
