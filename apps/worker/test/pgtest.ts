import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const PGBIN = process.env.PGBIN ?? "/opt/homebrew/opt/postgresql@17/bin";
const SUPA = new URL("../../../supabase/", import.meta.url).pathname;

/** Throwaway Postgres 17 + pgvector cluster with the local auth stub and all migrations applied. */
export async function startTestDb(): Promise<{ pool: pg.Pool; stop: () => Promise<void> }> {
  const dir = mkdtempSync("/tmp/jrpg.");                       // short path: unix socket limit
  const env = { ...process.env, LC_ALL: "en_US.UTF-8" };
  execFileSync(join(PGBIN, "initdb"), ["-D", dir, "-U", "postgres", "-A", "trust"], { stdio: "ignore", env });
  execFileSync(join(PGBIN, "pg_ctl"), ["-D", dir, "-o", `-k ${dir} -c listen_addresses=''`, "-l", join(dir, "log"), "-w", "start"], { stdio: "ignore", env });
  let pool: pg.Pool | undefined;
  const stop = async () => {
    await pool?.end().catch(() => {});
    spawnSync(join(PGBIN, "pg_ctl"), ["-D", dir, "-m", "immediate", "stop"], { stdio: "ignore", env });
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const admin = new pg.Client({ host: dir, user: "postgres", database: "postgres" });
    await admin.connect();
    await admin.query("create database job_radar_test");
    await admin.end();
    pool = new pg.Pool({ host: dir, user: "postgres", database: "job_radar_test", max: 4 });
    await pool.query(readFileSync(join(SUPA, "tests/local_auth_stub.sql"), "utf8"));
    for (const f of readdirSync(join(SUPA, "migrations")).sort()) await pool.query(readFileSync(join(SUPA, "migrations", f), "utf8"));
    return { pool, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}
