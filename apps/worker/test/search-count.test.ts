import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CriteriaConfig, titlePattern } from "@job-radar/core";
import { readFileSync } from "node:fs";
import { hardSql } from "../src/hard-sql.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>;
beforeAll(async () => {
  ({ pool, stop } = await startTestDb());
  await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
  const rows: [string, string[]][] = [["Senior Full-Stack Engineer", ["software_engineering"]], ["Backend Engineer", ["software_engineering"]], ["AI Engineer", ["ai_engineering"]], ["Account Executive", ["sales"]]];
  for (const [i, [title, tags]] of rows.entries()) {
    await pool.query("insert into postings (id, source_id, company, title, url, dedupe_key) values ($1,1,'A',$2,$3,$1)", [`p${i}`, title, `https://x/${i}`]);
    await pool.query("insert into posting_extracts (posting_id, facts, model) values ($1,$2,'m')", [`p${i}`, { function_tags: tags }]);
  }
}, 60_000);
afterAll(async () => stop?.());

describe("search rows and candidate query", () => {
  it.each(["full stack engineer", "ai engineers", "c++ developer", "sales analyst", "business analysis", "R&D lead"])("builds the same pattern as the app for %s", async (phrase) => {
    expect((await pool.query("select private.title_pattern($1) p", [phrase])).rows[0]!.p).toBe(titlePattern(phrase));
  });

  it("returns the postings matching the tags and the titles, with filter facts and no company or link", async () => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', true)");
      const find = async (tags: string[], titles: string[]) => (await client.query("select public.web_search_rows($1,$2) r", [tags, titles])).rows[0]!.r;
      expect((await find(["software_engineering"], [])).total).toBe(2);
      expect((await find([], ["ai engineer", "full stack engineer"])).total).toBe(2);
      expect((await find([], [])).total).toBe(0);
      const one = await find(["software_engineering"], ["full stack engineer"]);
      expect(one.total).toBe(1);
      expect(Object.keys(one.rows[0]).sort()).toEqual(["facts", "title"]);
      expect(one.rows[0].facts).toMatchObject({ employment_type: "unknown", workplace: "unknown", locations: [] });
    } finally { await client.query("rollback"); client.release(); }
  });

  it("answers the same from the stored rows, and a refresh follows new and closed postings", async () => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', true)");
      const find = async () => (await client.query("select public.web_search_rows(array['software_engineering'], array[]::text[]) r")).rows[0]!.r as { total: number; rows: { title: string }[] };
      const sorted = (r: Awaited<ReturnType<typeof find>>) => ({ total: r.total, rows: [...r.rows].sort((a, b) => a.title.localeCompare(b.title)) });
      const live = sorted(await find());
      await client.query("select private.refresh_search_postings()");
      expect(sorted(await find())).toEqual(live);
      await client.query("update postings set closed_at = now() where id = 'p0'");
      expect((await find()).total).toBe(2);                           // stored until the next refresh
      await client.query("select private.refresh_search_postings()");
      expect((await find()).total).toBe(1);
      await client.query("update postings set closed_at = null where id = 'p0'");
      await client.query("select private.refresh_search_postings()");
      expect((await find()).total).toBe(2);
    } finally { await client.query("rollback"); client.release(); }
  });

  const engine = () => CriteriaConfig.parse(JSON.parse(readFileSync(new URL("../../../data/fixtures/engine_criteria.json", import.meta.url), "utf8")));
  const run = async (hs: { inner: string; outer: string; params: unknown[] }) =>
    (await pool.query(`select title from (select p.title, e.facts, null::int yoe_text from postings p join posting_extracts e on e.posting_id=p.id where ${hs.inner}) b${hs.outer ? ` where ${hs.outer}` : ""} order by 1`, hs.params)).rows.map((r) => r.title);

  it.each(["anywhere", "local_only", "local_or_remote_anywhere"] as const)("the candidate query runs in %s mode with places listed", async (location_mode) => {
    const c = engine();
    expect(c.hard.locations.length).toBeGreaterThan(0);
    const cat = { name: "S", description: "d", function_tags: ["software_engineering"] };
    await expect(run(hardSql({ ...c, hard: { ...c.hard, location_mode } }, { candidateYoe: 1, cats: [cat], tagFilter: true }))).resolves.toBeInstanceOf(Array);
  });

  it("the candidate query brings a broad tag's row only when the title matches", async () => {
    const c = engine();
    const cat = { name: "Software", description: "d", function_tags: ["software_engineering"], tags_source: "derived" as const, title_include: [titlePattern("full stack engineer")] };
    expect(await run(hardSql({ ...c, hard: { ...c.hard, location_mode: "anywhere" } }, { candidateYoe: null, cats: [cat], tagFilter: true }))).toEqual(["Senior Full-Stack Engineer"]);
  });
});
