import { AsyncLocalStorage } from "node:async_hooks";
import { costUsd } from "@job-radar/core";
import type pg from "pg";
import type { Alerter } from "./mailer.js";

/**
 * Every LLM spend event lands in `llm_ledger`. Call sites report usage through `recordSpend`; the pool is installed once at startup
 * (`installLedger`), so no call site has to thread it through. Without an installed pool recording is a no-op (unit tests).
 * `withSpend` tags everything inside it with a purpose / one-time flag, so shared code (extract, verify) is attributed to whoever called it.
 */
export type Purpose = "extract" | "verify" | "preview" | "tags" | "onboarding" | "backfill" | "seniority" | "repay" | "other";
export interface SpendCtx { purpose?: Purpose; oneTime?: boolean; note?: string }

const als = new AsyncLocalStorage<SpendCtx>();
let sink: pg.Pool | null = null;
export const installLedger = (pool: pg.Pool | null) => { sink = pool; };
export const withSpend = <T>(ctx: SpendCtx, fn: () => Promise<T>): Promise<T> => als.run({ ...als.getStore(), ...ctx }, fn);
export const currentSpend = (): SpendCtx => als.getStore() ?? {};

export interface Usage { input: number; output: number; cacheRead?: number; cacheWrite?: number; calls?: number }

/** Record spend and return its cost. `purpose` is the call site's default; an enclosing `withSpend` overrides it. */
export async function recordSpend(model: string, usage: Usage, o: { purpose: Purpose; batch?: boolean; oneTime?: boolean }): Promise<number> {
  const ctx = currentSpend();
  const cost = costUsd(model, { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite }, { batch: o.batch });
  if (sink && (usage.input || usage.output || usage.calls)) {
    try {
      await sink.query(
        "insert into llm_ledger (purpose, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, calls, batch, cost_usd, one_time, note) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [ctx.purpose ?? o.purpose, model, usage.input, usage.output, usage.cacheRead ?? 0, usage.cacheWrite ?? 0, usage.calls ?? 0, !!o.batch, cost.toFixed(5), ctx.oneTime ?? !!o.oneTime, ctx.note ?? null]);
    } catch (e) { console.error(`ledger write failed: ${(e as Error).message}`); }      // never lose a paid result over bookkeeping
  }
  return cost;
}

const ET_DAY = "(now() at time zone 'America/New_York')::date";
/** Spend counted against today's (ET) cap: everything except explicitly confirmed one-time jobs. */
export async function spentToday(pool: pg.Pool): Promise<number> {
  const r = await pool.query<{ s: string }>(`select coalesce(sum(cost_usd),0) s from llm_ledger where not one_time and (at at time zone 'America/New_York')::date = ${ET_DAY}`);
  return Number(r.rows[0]!.s);
}
export async function spendByPurpose(pool: pg.Pool, days = 1): Promise<{ day: string; purpose: string; one_time: boolean; cost: number; calls: number }[]> {
  const r = await pool.query(`select (at at time zone 'America/New_York')::date::text as day, purpose, one_time, sum(cost_usd)::float as cost, sum(calls)::int as calls from llm_ledger where at > now() - ($1 || ' days')::interval group by 1,2,3 order by 1,2`, [String(days)]);
  return r.rows;
}

/** Send an alert at most once per ET day per kind. Returns true when this call sent it. */
export async function alertOnce(pool: pg.Pool, alert: Alerter, kind: string, subject: string, body: string): Promise<boolean> {
  const r = await pool.query(`insert into alerts_sent (day, kind) values (${ET_DAY}, $1) on conflict do nothing`, [kind]);
  if (!r.rowCount) return false;
  await alert(subject, body);
  return true;
}

export const DEFAULT_DAILY_CAP_USD = 1.0;
