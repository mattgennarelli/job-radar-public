import { readFileSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deriveCategoryTags, deriveMissingTags, tagVocabulary } from "../src/tags-derive.js";
import { loadPrefilter } from "../src/extract.js";
import { seedUser } from "../src/users.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>;
beforeAll(async () => ({ pool, stop } = await startTestDb()), 60_000);
afterAll(async () => stop?.());
beforeEach(async () => { await pool.query("truncate runs, matches, posting_extracts, postings, sources, criteria, profiles, users restart identity cascade"); });

const crit = () => JSON.parse(readFileSync(new URL("../../../data/fixtures/engine_criteria.json", import.meta.url), "utf8"));

describe("tag derivation", () => {
  it("vocabulary = tags seen on >= N extracted postings", async () => {
    await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
    for (let i = 0; i < 3; i++) {
      await pool.query("insert into postings (id, source_id, company, title, url, dedupe_key) values ($1,1,'A','t',$2,$1)", [`p${i}`, `https://x/${i}`]);
      await pool.query("insert into posting_extracts (posting_id, facts, model) values ($1,$2,'m')", [`p${i}`, { function_tags: i < 2 ? ["marketing", "rare"] : ["marketing"] }]);
    }
    expect(await tagVocabulary(pool, 2)).toEqual([{ tag: "marketing", n: 3 }, { tag: "rare", n: 2 }]);
  });
  it("keeps only tags that exist in the vocabulary, in the model's order, deduped", async () => {
    const vocab = [{ tag: "marketing", n: 9 }, { tag: "brand_marketing", n: 5 }];
    const llm = async () => '```json\n{"tags":["brand_marketing","made_up","marketing","brand_marketing"]}\n```';
    expect(await deriveCategoryTags(llm, vocab, { name: "Marketing", description: "d" })).toEqual(["brand_marketing", "marketing"]);
    expect(await deriveCategoryTags(async () => "not json", vocab, { name: "x", description: "d" })).toEqual([]);
  });
  it("fills only categories with no tags (or marked derived); manual tags are left alone", async () => {
    const c = crit();
    c.categories[0].function_tags = [];
    const orig = JSON.stringify(c.categories[1].function_tags);
    await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse')");
    await pool.query("insert into postings (id, source_id, company, title, url, dedupe_key) values ('p1',1,'A','t','https://x/1','p1')");
    await pool.query("insert into posting_extracts (posting_id, facts, model) values ('p1',$1,'m')", [{ function_tags: ["demand_planning"] }]);
    const out = await deriveMissingTags(pool, c, async () => '{"tags":["demand_planning"]}', { minCount: 1 });
    expect(out.derived.map((d) => d.category)).toEqual([c.categories[0].name]);
    expect(out.config.categories[0]).toMatchObject({ function_tags: ["demand_planning"], tags_source: "derived" });
    expect(JSON.stringify(out.config.categories[1].function_tags)).toBe(orig);
  });
});

describe("pre-extract filter covers every user", () => {
  it("a paused user's criteria are in the filter (activating or adding a user finds an extracted pool)", async () => {
    await seedUser(pool, { email: "p@x.test", timezone: "UTC", plan: "free", resumeText: "r", parsedProfile: {}, criteria: crit(), status: "paused" } as never);
    const pf = await loadPrefilter(pool, []);
    expect(pf.users).toBe(1);
    expect(pf.filter({ title: "Credit Analyst", location: "Dallas, TX", company: "Acme" })).toMatchObject({ keep: true });
  });
});
