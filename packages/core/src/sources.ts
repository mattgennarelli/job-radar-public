import { parse } from "yaml";
import { adzunaKey, fetchAdzuna, type AdzunaConfig, type AdzunaCreds } from "./fetchers/adzuna.js";
import { ashbyKey, fetchAshby, type AshbyConfig } from "./fetchers/ashby.js";
import { fetchGreenhouse, greenhouseKey, type GreenhouseConfig } from "./fetchers/greenhouse.js";
import { fetchLever, leverKey, type LeverConfig } from "./fetchers/lever.js";
import { fetchOracle, oracleKey, type OracleConfig } from "./fetchers/oracle.js";
import { fetchPaylocity, paylocityKey, type PaylocityConfig } from "./fetchers/paylocity.js";
import { fetchPhenom, phenomKey, type PhenomConfig } from "./fetchers/phenom.js";
import { fetchSuccessFactors, successFactorsKey, type SuccessFactorsConfig } from "./fetchers/successfactors.js";
import { fetchWorkday, workdayKey, type WorkdayConfig } from "./fetchers/workday.js";
import type { FetchContext, SourceConfig, SourceResult, SourceType } from "./types.js";

export interface SourceSeed { key: string; type: SourceType; config: SourceConfig; tags: string[]; /** seed-time on/off (omitted = leave the database value alone) */ enabled?: boolean; /** the vendor refuses our runners: not fetched, its old postings count as unverified */ blocked?: boolean }

const PLAIN_TYPES = ["workday", "greenhouse", "lever", "ashby", "paylocity", "phenom", "successfactors", "oracle"] as const;
const KEYERS: Record<(typeof PLAIN_TYPES)[number], (c: never) => string> = {
  workday: workdayKey as (c: never) => string, greenhouse: greenhouseKey as (c: never) => string,
  lever: leverKey as (c: never) => string, ashby: ashbyKey as (c: never) => string, paylocity: paylocityKey as (c: never) => string,
  phenom: phenomKey as (c: never) => string, successfactors: successFactorsKey as (c: never) => string,
  oracle: oracleKey as (c: never) => string,
};

/**
 * Parse data/sources.yaml. Only entries with `verified: true` are seeded (a live call returned jobs).
 * `default_tags` apply to entries without their own `tags`. `adzuna:` blocks define aggregator sources.
 */
export function parseSources(yamlText: string): SourceSeed[] {
  const doc = parse(yamlText) as Record<string, unknown>;
  const defaults = (doc.default_tags as string[] | undefined) ?? [];
  const out: SourceSeed[] = [];
  for (const type of PLAIN_TYPES) {
    for (const raw of (doc[type] as Record<string, unknown>[] | undefined) ?? []) {
      if (raw.verified !== true) continue;
      // an unquoted comma inside a flow-mapping value ({name: A (x, y), ...}) splits it into null-valued keys: fail loudly instead of seeding a broken name
      const stray = Object.entries(raw).filter(([, v]) => v === null).map(([k]) => k);
      if (stray.length) throw new Error(`${type} source "${String(raw.name)}": null-valued keys ${stray.join(", ")} (quote values that contain commas)`);
      const { tags, verified: _v, enabled, blocked, ...config } = raw;
      out.push({ key: KEYERS[type](config as never), type, config: config as SourceConfig, tags: (tags as string[] | undefined) ?? defaults, ...(typeof enabled === "boolean" ? { enabled } : {}), ...(blocked === true ? { enabled: false, blocked: true } : {}) });
    }
  }
  for (const raw of (doc.adzuna as Record<string, unknown>[] | undefined) ?? []) {
    const { tags, enabled, ...config } = raw;
    const c = config as unknown as AdzunaConfig;
    out.push({ key: adzunaKey(c), type: "adzuna", config: c, tags: (tags as string[] | undefined) ?? defaults, ...(typeof enabled === "boolean" ? { enabled } : {}) });
  }
  const keys = new Set<string>();
  for (const s of out) {
    if (keys.has(s.key)) throw new Error(`duplicate source key ${s.key}`);
    keys.add(s.key);
  }
  return out;
}

export function fetchSource(type: SourceType, config: SourceConfig, ctx: FetchContext, adzunaCreds?: AdzunaCreds): Promise<SourceResult> {
  switch (type) {
    case "workday": return fetchWorkday(config as WorkdayConfig, ctx);
    case "greenhouse": return fetchGreenhouse(config as GreenhouseConfig, ctx);
    case "lever": return fetchLever(config as LeverConfig, ctx);
    case "ashby": return fetchAshby(config as AshbyConfig, ctx);
    case "paylocity": return fetchPaylocity(config as PaylocityConfig, ctx);
    case "phenom": return fetchPhenom(config as PhenomConfig, ctx);
    case "successfactors": return fetchSuccessFactors(config as SuccessFactorsConfig, ctx);
    case "oracle": return fetchOracle(config as OracleConfig, ctx);
    case "adzuna":
      if (!adzunaCreds) throw new Error("Adzuna credentials not configured");
      return fetchAdzuna(config as AdzunaConfig, ctx, adzunaCreds);
  }
}
