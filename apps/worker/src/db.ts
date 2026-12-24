import pg from "pg";

export type Db = pg.Pool | pg.PoolClient;

/**
 * Egress meter: bytes received from Postgres (what Supabase bills as egress), counted on the socket and
 * attributed to the current stage label. A run writes its totals to egress_log (see recordEgress).
 */
export const egress = { total: 0, stage: "other", byStage: {} as Record<string, number> };
export function setEgressStage(name: string): void { egress.stage = name; }
export function resetEgress(): void { egress.total = 0; egress.stage = "other"; egress.byStage = {}; }
/**
 * facts without the bulky requirements text (57 of every 77 MB of facts), plus yoe_text: the years the requirement text itself states
 * (same rule as yearsFromRequirements in core: per requirement the smallest figure, across required ones the largest). `alias` = the posting_extracts alias.
 */
export const slimFacts = (alias = "e") => `(jsonb_set(${alias}.facts, '{requirements}', '[]'::jsonb) || jsonb_build_object('yoe_text', (
  select max(per) from (select (select min((m[1])::int) from regexp_matches(r->>'text', '(\\d{1,2})\\s*\\+?\\s*(?:(?:to|-|–)\\s*\\d{1,2}\\s*\\+?\\s*)?years?\\y', 'gi') as m) per
    from jsonb_array_elements(${alias}.facts->'requirements') r where coalesce(r->>'kind', '') <> 'soft') q)))`;
const mb = (n: number) => Math.round(n / 1e3) / 1000;
export function egressReport(): { total_mb: number; by_stage_mb: Record<string, number> } {
  return { total_mb: mb(egress.total), by_stage_mb: Object.fromEntries(Object.entries(egress.byStage).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, mb(v)])) };
}

export function connect(url = process.env.DATABASE_URL): pg.Pool {
  if (!url) throw new Error("DATABASE_URL is not set (put it in .env)");
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  pool.on("connect", (client) => {
    client.on("error", (e) => console.error("pg client error:", e.message));     // a dropped connection (the Mac slept) fails its query, not the process
    const stream = (client as unknown as { connection?: { stream?: NodeJS.EventEmitter } }).connection?.stream;
    stream?.on("data", (b: Buffer) => { egress.total += b.length; egress.byStage[egress.stage] = (egress.byStage[egress.stage] ?? 0) + b.length; });
  });
  pool.on("error", (e) => console.error("pg idle client error (ignored):", e.message));   // an idle pooled connection reset must not crash the process
  return pool;
}

/** Run fn in a transaction; `rollback: true` rolls back instead of committing (dry-run). */
export async function withTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>, opts: { rollback?: boolean } = {}): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    const out = await fn(c);
    await c.query(opts.rollback ? "rollback" : "commit");
    return out;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
