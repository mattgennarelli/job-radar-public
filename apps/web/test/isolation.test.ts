/** User A against user B through the real Auth + Data API of the LOCAL stack. Skipped when it isn't running (`supabase start`). */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createHmac } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadCards, loadContext, loadGroups, loadRequirements } from "@/lib/matches";
import { toForm } from "@/lib/criteria-form";
import { saveCriteria } from "@/lib/save-criteria";
import { signedRpc } from "@/lib/signed";
import { saveTrack } from "@/lib/save-track";
import { insertFakeData, type Person } from "../scripts/fake-data";
import { localStack, type LocalStack } from "../scripts/local";

let stack: LocalStack | null = null;
try { stack = localStack(); } catch { console.warn("local Supabase not running: isolation tests skipped"); }

const people: Person[] = ["a", "b"].map((k) => ({ key: `t${k}`, email: `iso-${k}@example.test`, resume: ["Test Person", "EXPERIENCE", "Analyst | Example Co — Jan 2025 – Present", "• Did test work"] }));

vi.mock("server-only", () => ({}));
const SECRET = "test-only-secret-".repeat(3);

describe.skipIf(!stack)("row-level security through the API", () => {
  let previousSecret: string | undefined;
  let db: pg.Client, admin: SupabaseClient, a: SupabaseClient, b: SupabaseClient;
  const ids: Record<string, string> = {};
  const fresh = (key: string) => createClient(stack!.url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const signIn = async (email: string) => {
    const { data } = await admin.auth.admin.generateLink({ type: "magiclink", email });
    const c = fresh(stack!.anonKey);
    const { error } = await c.auth.verifyOtp({ token_hash: data.properties!.hashed_token, type: "email" });
    if (error) throw error;
    return c;
  };
  const cleanup = async () => {
    await db.query("delete from users where email = any($1)", [people.map((p) => p.email)]);
    await db.query("delete from postings where id like 'fake:t%'");
    for (const u of (await admin.auth.admin.listUsers()).data.users) if (/^(iso-|uninvited@)/.test(u.email ?? "")) await admin.auth.admin.deleteUser(u.id);
  };

  beforeAll(async () => {
    admin = fresh(stack!.serviceKey);
    db = new pg.Client({ connectionString: stack!.dbUrl });
    await db.connect();
    await cleanup();
    for (const p of people) ids[p.key] = (await admin.auth.admin.createUser({ email: p.email, email_confirm: true })).data.user!.id;
    await insertFakeData(db, ids, 4, people);
    // search tags need 10 open postings each: add our own so this does not depend on what else is in the database
    await db.query(`with p as (insert into postings (id, source_id, company, title, url, dedupe_key)
        select 'fake:t-vocab:' || i, (select id from sources where name = 'fake:demo'), 'Contoso Foods', 'Planner', 'https://jobs.example.test/v/' || i, 'fake:t-vocab:' || i from generate_series(1, 24) i returning id)
      insert into posting_extracts (posting_id, facts, model)
        select id, jsonb_build_object('function_tags', case when split_part(id, ':', 3)::int <= 12 then '["iso_broad", "iso_narrow"]'::jsonb else '["iso_broad"]'::jsonb end), 'fake' from p`);
    previousSecret = (await db.query("select value from private.app_secrets where name = 'web_write'")).rows[0]?.value;
    await db.query("insert into private.app_secrets (name, value) values ('web_write', $1) on conflict (name) do update set value = excluded.value", [SECRET]);
    process.env.WEB_WRITE_SECRET = SECRET;
    [a, b] = [await signIn(people[0]!.email), await signIn(people[1]!.email)];
  });
  afterAll(async () => {
    if (!db) return;
    if (previousSecret) await db.query("update private.app_secrets set value = $1 where name = 'web_write'", [previousSecret]);      // leave a seeded dev stack working
    await cleanup();
    await db.end();
  });

  it("A sees only A's matches, profile, criteria and postings", async () => {
    const groups = await loadGroups(a);
    expect(groups.flatMap((g) => g.ids).sort()).toEqual(["fake:ta:0", "fake:ta:1", "fake:ta:2"]);       // the 4th was never delivered
    for (const t of ["matches", "profiles", "criteria"]) expect((await a.from(t).select("user_id").eq("user_id", ids.tb!)).data).toEqual([]);
    expect((await a.from("postings").select("id").like("id", "fake:tb:%")).data).toEqual([]);
    expect((await a.from("posting_extracts").select("posting_id").like("posting_id", "fake:tb:%")).data).toEqual([]);
  });

  it("cards carry no score and only database links", async () => {
    const cards = await loadCards(a, await loadGroups(a));
    expect(cards).toHaveLength(3);
    expect(JSON.stringify(cards)).not.toMatch(/score|"fit"/);
    expect(cards.every((c) => c.url.startsWith("https://jobs.example.test/ta/"))).toBe(true);
  });

  it("A cannot change B's rows, or any pipeline-owned column of their own", async () => {
    await a.from("matches").update({ status: "not_interested", notes: "A was here" }).eq("user_id", ids.tb!);
    expect((await db.query("select 1 from matches where user_id=$1 and (status<>'new' or notes is not null)", [ids.tb])).rowCount).toBe(0);
    for (const change of [{ score: 100 }, { verify_result: {} }, { delivered_at: new Date().toISOString() }, { dismissed_at: null }, { link_url: "https://evil.test" }, { sheet_status: "new" }])
      expect((await a.from("matches").update(change).eq("user_id", ids.ta!)).error, JSON.stringify(change)).toBeTruthy();
    expect((await a.from("users").update({ plan: "paid" }).eq("id", ids.ta!)).error).toBeTruthy();
    for (const t of ["profiles", "criteria"]) {
      expect((await a.from(t).update(t === "profiles" ? { resume_text: "x" } : { config: {} }).eq("user_id", ids.ta!)).error).toBeTruthy();
      expect((await a.from(t).delete().eq("user_id", ids.tb!)).error).toBeTruthy();
    }
  });

  it("saving works on own jobs only", async () => {
    const input = { status: "applied", notes: "sent", wasStatus: "new", wasNotes: "" };
    expect(await saveTrack(a, { ...input, postingId: "fake:tb:0" })).toMatchObject({ ok: false });
    expect(await saveTrack(a, { ...input, postingId: "fake:ta:0" })).toEqual({ ok: true });
    expect((await db.query("select status, notes from matches where posting_id='fake:ta:0'")).rows[0]).toEqual({ status: "applied", notes: "sent" });
    expect((await loadGroups(b)).every((g) => g.status === "new" && !g.notes)).toBe(true);
  });

  it("invite only: an unknown address can't sign up or get an account", async () => {
    const c = fresh(stack!.anonKey);
    expect((await c.auth.signInWithOtp({ email: "uninvited@example.test", options: { shouldCreateUser: true } })).error).toBeTruthy();
    expect((await c.auth.signUp({ email: "uninvited@example.test", password: "a-long-password-1" })).error).toBeTruthy();
    expect((await admin.auth.admin.listUsers()).data.users.some((u) => u.email === "uninvited@example.test")).toBe(false);
  });

  const criteriaOf = async (id: string) => (await db.query("select config, version, prior_sigs from criteria where user_id=$1", [id])).rows[0];
  const save = async (c: SupabaseClient, id: string, change: object, confirmed = false) => {
    const now = await criteriaOf(id);
    return saveCriteria(c, id, { ...toForm(now.config), ...change }, { version: now.version, confirmed, llm: null });
  };

  it("criteria can't be written without the server's signature, or for someone else", async () => {
    const before = await criteriaOf(ids.tb!);
    const body = JSON.stringify({ uid: ids.tb, exp: 9999999999, version: before.version, config: before.config, recheck: false });
    for (const [c, signature] of [[a, "forged"], [a, createHmac("sha256", SECRET).update(body).digest("hex")]] as const)
      expect((await c.rpc("web_save_criteria", { p_payload: body, p_signature: signature })).error).toBeTruthy();
    expect(await signedRpc(a, ids.tb!, "web_save_criteria", { version: before.version, config: before.config, recheck: false })).toMatchObject({ ok: false });
    expect(await criteriaOf(ids.tb!)).toEqual(before);
  });

  it("invalid criteria are rejected and hidden fields survive a save", async () => {
    await db.query("update criteria set config = jsonb_set(config, '{output,verify_cap}', '37') where user_id=$1", [ids.ta]);
    expect(await save(a, ids.ta!, { workplace: [] })).toHaveProperty("error");
    expect(await save(a, ids.ta!, { payFloor: "1000" })).toEqual({ saved: true });
    const { config, prior_sigs } = await criteriaOf(ids.ta!);
    expect(config.hard.pay_floor).toBe(1000);
    expect(config.output.verify_cap).toBe(37);
    expect(prior_sigs).toEqual([]);                        // a hard-filter change re-checks nothing
  });

  it("a category edit asks first, keeps jobs listed as being re-checked, and is allowed once a day", async () => {
    await db.query("update matches set verify_sig = $2 where user_id=$1", [ids.ta, (await loadContext(a)).sig]);
    const before = (await loadGroups(a)).map((g) => g.id).sort();
    const categories = toForm((await criteriaOf(ids.ta!)).config).categories.map((c, i) => (i === 0 ? { ...c, enabled: false } : c));
    expect(await save(a, ids.ta!, { categories })).toHaveProperty("confirm");
    expect(await save(a, ids.ta!, { categories }, true)).toEqual({ saved: true });
    const after = await loadGroups(a);
    expect(after.map((g) => g.id).sort()).toEqual(before);
    expect(after.every((g) => g.recheck)).toBe(true);
    const again = toForm((await criteriaOf(ids.ta!)).config).categories.map((c) => ({ ...c, enabled: true }));
    expect((await save(a, ids.ta!, { categories: again }, true)).error).toMatch(/limit/);
  });

  it("resume files are private to their owner", async () => {
    const file = new Blob(["resume"], { type: "text/plain" });
    expect((await a.storage.from("resumes").upload(`${ids.ta}/resume.txt`, file, { upsert: true })).error).toBeNull();
    expect((await b.storage.from("resumes").download(`${ids.ta}/resume.txt`)).error).toBeTruthy();
    expect((await b.storage.from("resumes").upload(`${ids.ta}/other.txt`, file)).error).toBeTruthy();
    await admin.storage.from("resumes").remove([`${ids.ta}/resume.txt`]);
  });

  it("requirement evidence is read per job, and only for your own", async () => {
    const id = (await loadGroups(a))[0]!.id;
    expect((await loadRequirements(a, id)).length).toBeGreaterThan(0);
    expect(await loadRequirements(b, id)).toEqual([]);
  });

  it("a new category shows its tags with counts before saving, and never keeps a broad one", async () => {
    await db.query("delete from user_quota where user_id=$1", [ids.tb]);
    const { config, version } = await criteriaOf(ids.tb!);
    const vocab = (await b.rpc("web_tag_vocabulary")).data as { tag: string; n: number }[];
    expect(vocab.length).toBeGreaterThan(1);
    const [broad, narrow] = [vocab[0]!, vocab.at(-1)!];
    process.env.TAG_MAX_OPEN_POSTINGS = String(broad.n - 1);
    const llm = async () => JSON.stringify({ tags: [broad.tag, narrow.tag] });
    const form = { ...toForm(config), categories: [...toForm(config).categories, { name: "New work", description: "Specific work", enabled: true }] };
    const first = await saveCriteria(b, ids.tb!, form, { version, confirmed: false, llm });
    expect(first.review).toEqual([{ name: "New work", description: "Specific work", tags: [{ tag: narrow.tag, n: narrow.n }], titles: [], open: narrow.n }]);
    expect((await criteriaOf(ids.tb!)).version).toBe(version);
    const broadOnly = await saveCriteria(b, ids.tb!, form, { version, confirmed: false, llm: async () => JSON.stringify({ tags: [broad.tag] }) });
    expect(broadOnly.error).toMatch(/specific search tag/);
    const forged = [{ name: "New work", description: "Specific work", tags: [broad.tag] }];
    expect((await saveCriteria(b, ids.tb!, form, { version, confirmed: true, llm: null, reviewed: forged })).error).toMatch(/specific search tag/);
    expect(await saveCriteria(b, ids.tb!, form, { version, confirmed: true, llm: null, reviewed: [{ ...forged[0]!, tags: [narrow.tag] }] })).toEqual({ saved: true });
    expect((await criteriaOf(ids.tb!)).config.categories.at(-1).function_tags).toEqual([narrow.tag]);
    delete process.env.TAG_MAX_OPEN_POSTINGS;
  });

  it("a cosmetic save costs nothing; a matching change re-checks, once a day, and only for its owner", async () => {
    const profileOf = async (id: string) => (await db.query("select resume_text, parsed_profile, resume_file_path, version from profiles where user_id=$1", [id])).rows[0];
    const [mine, theirs] = [await profileOf(ids.ta!), await profileOf(ids.tb!)];
    const send = (version: number, resume_text: string, parsed: object) => signedRpc(a, ids.ta!, "web_save_profile", { version, resume_text, parsed_profile: parsed, resume_path: `${ids.ta}/resume.txt`, prior_sig: "old" });
    const rechecks = async (resume: string, parsed: object) => (await a.rpc("web_profile_rechecks", { p_resume: resume, p_parsed: parsed })).data;
    await db.query("delete from user_quota where user_id=$1", [ids.ta]);
    // rows from before signatures existed are matched by version numbers
    await db.query("update matches set verify_sig = null, profile_version = $2, criteria_version = $3 where user_id=$1", [ids.ta, mine.version, (await criteriaOf(ids.ta!)).version]);

    const renamed = { ...mine.parsed_profile, name: "New Name", summary: "Another sentence" };
    const reformatted = `New Name\nnew@example.test | 555-0199\n${(mine.resume_text as string).split("\n").slice(1).join("\n\n  ")}`;
    expect(await rechecks(reformatted, renamed)).toBe(false);
    expect(await send(mine.version, reformatted, renamed)).toEqual({ ok: true });
    expect(await profileOf(ids.ta!)).toMatchObject({ resume_text: reformatted, version: mine.version, resume_file_path: `${ids.ta}/resume.txt` });

    const skilled = { ...renamed, skills: ["Forecasting"] };
    expect(await rechecks(reformatted, skilled)).toBe(true);
    expect(await send(mine.version, reformatted, skilled)).toEqual({ ok: true });
    expect((await profileOf(ids.ta!)).version).toBe(mine.version + 1);
    expect((await criteriaOf(ids.ta!)).prior_sigs).toContain("old");
    expect((await db.query("select count(*)::int n from matches where user_id=$1 and verify_sig is distinct from 'old'", [ids.ta])).rows[0].n).toBe(0);
    expect(await send(mine.version, reformatted, renamed)).toMatchObject({ ok: false });                                     // stale page
    expect(await send(mine.version + 1, `${reformatted}\n- Ran the supplier review`, skilled)).toMatchObject({ ok: false }); // second real edit today
    expect(await send(mine.version + 1, reformatted, { ...skilled, name: "Third Name" })).toEqual({ ok: true });              // cosmetic still fine
    expect(await profileOf(ids.tb!)).toEqual(theirs);
  });
});
