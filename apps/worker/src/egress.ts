import type pg from "pg";
import { egress, egressReport } from "./db.js";
import { alertOnce } from "./ledger.js";
import type { Alerter } from "./mailer.js";

/** Supabase bills egress per cycle (refills on the plan's anniversary day). */
export const EGRESS = {
  quotaBytes: 5.5e9,            // plan quota
  runAlertBytes: 250e6,         // one run over this -> alert
  monthAlertBytes: 4e9,         // cycle on pace for more than this -> alert
  hardStopBytes: 3.5e9,         // cycle total past this -> non-essential stages refuse to run
};

/** Start of the billing cycle containing `now` (UTC midnight of the cycle day; EGRESS_CYCLE_DAY, default 26). */
export function cycleStart(now: Date, day = Number(process.env.EGRESS_CYCLE_DAY ?? 26)): Date {
  let y = now.getUTCFullYear(), m = now.getUTCMonth();
  if (now.getUTCDate() < day) { m -= 1; if (m < 0) { m = 11; y -= 1; } }
  return new Date(Date.UTC(y, m, day));
}
/** Linear projection of the cycle total from the bytes so far (needs >= 1 day of history; otherwise null). */
export function projectCycle(bytesSoFar: number, now: Date, start = cycleStart(now)): number | null {
  const days = (now.getTime() - start.getTime()) / 864e5;
  return days < 1 ? null : (bytesSoFar / days) * 30;
}

export async function cycleBytes(pool: pg.Pool, now = new Date()): Promise<number | null> {
  try { return Number((await pool.query<{ b: string }>("select coalesce(sum(bytes),0) b from egress_log where at >= $1", [cycleStart(now)])).rows[0]!.b); }
  catch { return null; }                                  // table not migrated yet: no guard rather than a crash
}

/** Non-essential work (dry-runs, re-verifies, previews, reports) refuses to start once the cycle is past hardStopBytes. */
export async function nonEssentialAllowed(pool: pg.Pool, now = new Date()): Promise<{ ok: boolean; bytes: number | null }> {
  const bytes = await cycleBytes(pool, now);
  return { ok: bytes == null || bytes <= EGRESS.hardStopBytes, bytes };
}

/** Write this process's meter to egress_log and alert on a heavy run or a heavy pace (each at most once per day). */
export async function recordEgress(pool: pg.Pool, kind: string, alert?: Alerter | null, now = new Date()): Promise<{ runMb: number; cycleMb: number | null; projectedMb: number | null }> {
  const rep = egressReport();
  const runMb = rep.total_mb;
  try { await pool.query("insert into egress_log (kind, bytes, by_stage) values ($1,$2,$3)", [kind, egress.total, rep.by_stage_mb]); }
  catch { return { runMb, cycleMb: null, projectedMb: null }; }
  const cyc = await cycleBytes(pool, now);
  const proj = cyc == null ? null : projectCycle(cyc, now);
  if (alert) {
    const mb = (n: number) => `${Math.round(n / 1e6)} MB`;
    if (egress.total > EGRESS.runAlertBytes)
      await alertOnce(pool, alert, "egress-run", `egress: one ${kind} run pulled ${mb(egress.total)}`, `Budget is ${mb(EGRESS.runAlertBytes)} per run.\nBy stage (MB): ${JSON.stringify(rep.by_stage_mb)}`);
    if (proj != null && proj > EGRESS.monthAlertBytes)
      await alertOnce(pool, alert, "egress-pace", `egress: cycle on pace for ${(proj / 1e9).toFixed(1)} GB`, `Used ${mb(cyc!)} since ${cycleStart(now).toISOString().slice(0, 10)}; alert threshold ${mb(EGRESS.monthAlertBytes)}, quota ${mb(EGRESS.quotaBytes)}. Past ${mb(EGRESS.hardStopBytes)} dry-runs and re-verifies refuse to run.`);
  }
  return { runMb, cycleMb: cyc == null ? null : Math.round(cyc / 1e4) / 100, projectedMb: proj == null ? null : Math.round(proj / 1e4) / 100 };
}
