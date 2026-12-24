import { mkdtempSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { describeProfile, stageActivation } from "../src/activate.js";
import { hydrateDescriptions } from "../src/hydrate.js";
import { ingestSource, seedSources } from "../src/ingest.js";
import { coverageCheck } from "../src/onboarding.js";
import { pruneDescriptions } from "../src/prune.js";
import { seedUser } from "../src/users.js";
import { startTestDb } from "./pgtest.js";

let pool: pg.Pool, stop: () => Promise<void>;
beforeAll(async () => ({ pool, stop } = await startTestDb()), 60_000);
afterAll(async () => stop?.());
beforeEach(async () => { await pool.query("truncate runs, matches, posting_extracts, postings, sources, criteria, profiles, users restart identity cascade"); });
const crit = () => JSON.parse(readFileSync(new URL("../../../data/fixtures/engine_criteria.json", import.meta.url), "utf8"));
const facts = (tags: string[], city = "Dallas") => ({ seniority: "analyst", employment_type: "full_time", yoe_min: 1, yoe_max: null, pay_min: 120000, pay_max: 140000, pay_period: "year", locations: [{ city, state: "TX", country: "US" }], workplace: "onsite", remote_scope: null, start_date: null, function_tags: tags, requirements: [] });
async function posting(id: string, o: { title?: string; tags?: string[]; city?: string; extract?: boolean; desc?: string | null } = {}) {
  await pool.query("insert into sources (name, type) values ('greenhouse:a','greenhouse') on conflict do nothing");
  await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key) values ($1,1,'Acme',$2,'Dallas, TX',$3,$4,$1)", [id, o.title ?? "Credit Analyst", `https://x/${id}`, o.desc === undefined ? "long description text" : o.desc]);
  if (o.extract !== false) await pool.query("insert into posting_extracts (posting_id, facts, model) values ($1,$2,'t')", [id, facts(o.tags ?? ["demand_planning"], o.city)]);
}

describe("description pruning", () => {
  it("keeps survivors for ANY user (paused too) and real matches; drops the rest; pending-by-prefilter keep their text", async () => {
    await seedUser(pool, { email: "p@x.test", timezone: "UTC", plan: "free", resumeText: "r", parsedProfile: {}, criteria: crit(), status: "paused" } as never);
    await posting("survivor");                                              // Dallas + demand_planning: a survivor for the paused user
    await posting("wrong-city", { city: "Denver" });                        // fails the hard filters for every user
    await posting("wrong-tags", { tags: ["marketing"] });                   // no category overlap
    await posting("pending", { extract: false });                           // not extracted yet, passes the pre-filter
    await posting("nobody", { extract: false, title: "Teller Intern" });    // not extracted, fails the pre-filter
    const r = await pruneDescriptions(pool, { prefilter: (p) => ({ keep: !/intern/i.test(p.title) }) });
    expect(r).toMatchObject({ pruned: 3 });
    const d = Object.fromEntries((await pool.query("select id, description is null pruned, feed_meta->>'pruned' flag from postings")).rows.map((x) => [x.id, x.pruned]));
    expect(d).toEqual({ survivor: false, "wrong-city": true, "wrong-tags": true, pending: false, nobody: true });
  });
  it("a pruned description is not refilled by the next ingest, and can be re-fetched on demand", async () => {
    await seedSources(pool, [{ key: "greenhouse:a", type: "greenhouse", config: { name: "A", token: "a" } as never, tags: [] }]);
    const row = (await pool.query("select id, name, type, config, consecutive_zero_runs, enabled from sources")).rows[0];
    const p = { id: "greenhouse:a:1", company: "A", title: "Role", location: "Dallas, TX", url: "https://x/1", posted: null, description: "full text", viaAggregator: false, feedMeta: {} };
    const res = { key: "greenhouse:a", ok: true, scanned: 1, postings: [p], openIds: [p.id], allowZero: false, warnings: [] };
    await ingestSource(pool, row, { fetcher: async () => res, keepDescription: () => false });          // fails the pre-filter: stored without text
    expect((await pool.query("select description, feed_meta->>'pruned' flag from postings")).rows[0]).toMatchObject({ description: null, flag: "true" });
    await ingestSource(pool, row, { fetcher: async () => res, keepDescription: () => true });           // next day: still pruned, not refilled
    expect((await pool.query("select description from postings")).rows[0].description).toBeNull();
    expect(await hydrateDescriptions(pool, [p.id], { fetcher: (async () => res) as never })).toBe(1);
    expect((await pool.query("select description, feed_meta->>'pruned' flag from postings")).rows[0]).toMatchObject({ description: "full text", flag: null });
  });
  it("re-fetch asks the source for detail only on the wanted postings (the rest of the source is marked known)", async () => {
    await seedSources(pool, [{ key: "greenhouse:a", type: "greenhouse", config: { name: "A", token: "a" } as never, tags: [] }]);
    const sid = (await pool.query("select id from sources")).rows[0].id;
    for (const id of ["w", "o1", "o2"]) await pool.query("insert into postings (id, source_id, company, title, location, url, description, dedupe_key, feed_meta) values ($1,$2,'A','R','X','https://x/'||$1,null,$1,'{\"pruned\":true}')", [id, sid]);
    let known: ReadonlySet<string> | undefined;
    const p = { id: "w", company: "A", title: "R", location: "X", url: "https://x/w", posted: null, description: "text", viaAggregator: false, feedMeta: {} };
    const fetcher = (async (_t: unknown, _c: unknown, ctx: { knownDetail: ReadonlySet<string> }) => { known = ctx.knownDetail; return { key: "k", ok: true, scanned: 1, postings: [p], openIds: null, allowZero: false, warnings: [] }; });
    expect(await hydrateDescriptions(pool, ["w"], { fetcher: fetcher as never })).toBe(1);
    expect([...known!].sort()).toEqual(["o1", "o2"]);
  });
});

describe("onboarding coverage check", () => {
  it("reports matching open postings per category before anyone pays", async () => {
    await posting("a"); await posting("b", { tags: ["procurement"] }); await posting("c", { city: "Denver" });
    const r = await coverageCheck(pool, crit(), { noiseWords: [] });
    expect(r.openPostings).toBe(3);
    expect(r.categories.find((c) => c.name === "Supply Chain Planning")!.matching).toBe(1);
    expect(r.categories.find((c) => c.name.startsWith("Procurement"))!.matching).toBe(1);
    expect(r.cuts.location).toBe(1);
    expect(r.survivors).toBe(2);
  });
});

describe("activation staging", () => {
  it("parses the resume with the model, keeps agreed credits, shows the profile, stages without touching the DB", async () => {
    await seedUser(pool, { email: "jordan@dryrun.local", timezone: "America/Chicago", plan: "free", resumeText: "old", parsedProfile: { summary: "seed", yoe_credits: [{ reason: "MS Logistics", years: 1 }] }, criteria: crit(), status: "paused" } as never);
    const dir = mkdtempSync("/tmp/act."); const resume = `${dir}/r.txt`;
    writeFileSync(resume, "Contoso — Associate (Jan 2024 - Present)\nExample State University — MS Logistics 2024\nCPIM in progress");
    const llm = async () => JSON.stringify({ name: "Test Person", summary: "Planning associate", education: [{ school: "Example State University", degree: "MS", field: "Logistics", year: "2024" }], experience: [{ employer: "Contoso", title: "Associate", start: "Jan 2024", end: "Present" }], skills: ["Excel"], certifications: [{ name: "CPIM", status: "in progress" }] });
    const s = await stageActivation(pool, { key: "jordan", email: "real@x.com", sheetId: "SHEET", resumeFile: resume, outRoot: dir, llm });
    expect(s.email).toBe("real@x.com");
    expect((s.parsedProfile as { yoe_credits: { years: number }[] }).yoe_credits[0]!.years).toBe(1);
    const text = describeProfile(s);
    expect(text).toContain("Planning associate"); expect(text).toContain("CPIM (in progress)"); expect(text).toContain("MS Logistics = 1y");
    expect((await pool.query("select email, status from users")).rows[0]).toEqual({ email: "jordan@dryrun.local", status: "paused" });     // nothing applied yet
  });
});
