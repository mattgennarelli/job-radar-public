import { buildExtractionInput, costUsd, EXTRACT_MODEL, isUsLocation, parseFacts, type Location } from "@job-radar/core";
import type pg from "pg";
import { batchKey, runBatches, textOf, type BatchApi, type BatchRequest } from "./batch.js";
import { recordSpend } from "./ledger.js";
import { extractParams, type PendingPosting } from "./extract.js";

/** Postings whose stored pay may be in a non-USD currency: every stated location is outside the US, or the stored number is implausibly large for any annual salary. */
export interface RepayRow extends PendingPosting { hasPay: boolean; reason: "non_us" | "huge_pay" }

export async function selectRepay(pool: pg.Pool, opts: { onlyWithPay?: boolean } = {}): Promise<RepayRow[]> {
  const r = await pool.query<PendingPosting & { facts: { locations: Location[]; pay_min: number | null; pay_max: number | null; pay_period: string | null; pay_currency?: string | null } }>(
    `select p.id, p.company, p.title, p.location, p.posted, p.description, p.feed_meta, s.name as source, e.facts
       from postings p join sources s on s.id = p.source_id join posting_extracts e on e.posting_id = p.id
      where p.closed_at is null`);
  const out: RepayRow[] = [];
  for (const { facts, ...p } of r.rows) {
    if (facts.pay_currency !== undefined) continue;                              // already extracted with the currency field
    const hasPay = facts.pay_min != null || facts.pay_max != null;
    const big = (x: number | null) => x != null && (facts.pay_period === "hour" ? x * 2080 : x) >= 1_000_000;
    const nonUs = facts.locations.length > 0 && !facts.locations.some(isUsLocation);
    const reason = big(facts.pay_max) || big(facts.pay_min) ? "huge_pay" : nonUs ? "non_us" : null;
    if (!reason || (opts.onlyWithPay && !hasPay)) continue;
    out.push({ ...p, hasPay, reason });
  }
  return out;
}

export interface RepayStats { selected: number; updated: number; failed: number; inputTokens: number; outputTokens: number; costUsd: number; currencies: Record<string, number> }

/** Re-run extraction for the selected postings but write ONLY the pay fields back; everything else in `facts` stays as it was. */
export async function runRepay(pool: pg.Pool, rows: RepayRow[], o: { batchApi: BatchApi; system: string; pollMs?: number; resumeIds?: string[] }): Promise<RepayStats> {
  const st: RepayStats = { selected: rows.length, updated: 0, failed: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, currencies: {} };
  const byId = new Map(rows.map((p) => [batchKey(p.id), p]));
  const requests: BatchRequest[] = rows.map((p) => ({ custom_id: batchKey(p.id), params: extractParams(o.system, buildExtractionInput({ ...p, feedMeta: p.feed_meta } as never)) }));
  const { results } = await runBatches(o.batchApi, requests, { pollMs: o.pollMs, resumeIds: o.resumeIds, onSubmitted: async (ids) => { console.log("batch ids (resume with --resume-batch=):", ids.join(",")); } });
  for (const [id, r] of results) {
    const p = byId.get(id);
    if (!p) continue;
    if (r.type !== "succeeded" || !r.message) { st.failed++; continue; }
    const u = r.message.usage;
    st.inputTokens += u.input_tokens; st.outputTokens += u.output_tokens;
    st.costUsd += costUsd(EXTRACT_MODEL, { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens ?? 0 }, { batch: true });
    let raw: unknown; try { raw = JSON.parse(textOf(r.message.content) ?? ""); } catch { st.failed++; continue; }
    const parsed = parseFacts(raw);
    if (!parsed.ok) { st.failed++; continue; }
    const f = parsed.facts;
    await pool.query(
      `update posting_extracts set facts = facts || jsonb_build_object('pay_min',$2::numeric,'pay_max',$3::numeric,'pay_period',$4::text,'pay_currency',$5::text) where posting_id=$1`,
      [p.id, f.pay_min, f.pay_max, f.pay_period, f.pay_currency]);
    st.updated++;
    const k = f.pay_currency ?? (f.pay_min == null && f.pay_max == null ? "(no pay)" : "(unstated)");
    st.currencies[k] = (st.currencies[k] ?? 0) + 1;
  }
  await recordSpend(EXTRACT_MODEL, { input: st.inputTokens, output: st.outputTokens, calls: st.updated + st.failed }, { purpose: "repay", batch: true, oneTime: true });
  return st;
}
