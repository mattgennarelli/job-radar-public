import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>;
beforeAll(async () => ({ pool, stop } = await startTestDb()), 60_000);
afterAll(async () => stop?.());

const add = (from: number, to: number, tag: string) => pool.query(
  `with p as (insert into postings (id, source_id, company, title, url, dedupe_key)
     select 'p' || i, 1, 'A', 'T', 'https://x/' || i, 'p' || i from generate_series($1::int, $2::int) i returning id)
   insert into posting_extracts (posting_id, facts, model) select id, jsonb_build_object('function_tags', jsonb_build_array($3::text)), 'm' from p`, [from, to, tag]);
const vocabulary = async (signedIn = true) => {
  const c = await pool.connect();
  try {
    await c.query("select set_config('request.jwt.claim.sub', $1, false)", [signedIn ? "00000000-0000-4000-8000-000000000001" : ""]);
    return (await c.query("select tag, n from public.web_tag_vocabulary()")).rows;
  } finally { c.release(); }
};

describe("search tag counts", () => {
  it("are counted live until stored, then served from the store until the next refresh", async () => {
    await pool.query("insert into sources (name, type) values ('greenhouse:a', 'greenhouse')");
    await add(1, 12, "planning");
    await add(13, 17, "rare");                                        // under 10 postings: never listed
    expect(await vocabulary()).toEqual([{ tag: "planning", n: 12 }]);
    await pool.query("select private.refresh_tag_counts()");
    await add(100, 119, "procurement");
    expect(await vocabulary()).toEqual([{ tag: "planning", n: 12 }]);
    await pool.query("select private.refresh_tag_counts()");
    expect(await vocabulary()).toEqual([{ tag: "procurement", n: 20 }, { tag: "planning", n: 12 }]);
    expect(await vocabulary(false)).toEqual([]);
  });
});
