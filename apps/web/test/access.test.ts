/** Who can reach what, without any database: every private page and server action must turn away a signed-out visitor. */
import { readdirSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EMPTY_CONFIG, toForm } from "@/lib/criteria-form";
import { saveCriteria } from "@/lib/save-criteria";
import { config as proxyConfig, proxy } from "@/proxy";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ getAll: () => [], set: () => {} }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`redirect:${to}`); } }));

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f)).map((f) => `${SRC}/${f}`);
const actionFiles = files.filter((f) => /^\s*["']use server["']/.test(readFileSync(f, "utf8"))).map((f) => relative(SRC, f));
/** Actions a signed-out visitor is meant to call. Adding one here is a decision. */
const PUBLIC = new Set(["app/login/actions.ts#requestLink", "app/auth/confirm/actions.ts#confirmSignIn", "app/(app)/actions.ts#signOut", "app/join/actions.ts#join"]);

const calls: string[] = [];
beforeAll(() => {
  vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:9");
  vi.stubEnv("SUPABASE_ANON_KEY", "test-anon-key");
  vi.stubGlobal("fetch", async (input: unknown) => { calls.push(String(input)); throw new Error("no network in this test"); });
});
afterAll(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("signed-out visitors", () => {
  it("finds the server actions", () => expect(actionFiles.length).toBeGreaterThanOrEqual(5));

  it.each(actionFiles)("every action in %s checks the session itself", async (file) => {
    const module = await import(/* @vite-ignore */ `${SRC}/${file}`) as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const guarded = Object.entries(module).filter(([name, fn]) => typeof fn === "function" && !PUBLIC.has(`${file}#${name}`));
    for (const [name, action] of guarded) await expect(action({}, new FormData()), `${file}#${name}`).rejects.toThrow("redirect:/login");
    expect(calls, "no data request is made for a visitor with no session").toEqual([]);
  });

  const privatePages = readdirSync(`${SRC}/app/(app)`, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);

  it.each(privatePages)("/%s is sent to sign-in by the proxy", async (page) => {
    expect(proxyConfig.matcher).toContain(`/${page}/:path*`);
    const response = await proxy(new NextRequest(`http://localhost/${page}`));
    expect(response.status).toBe(307);
    expect(new URL(response.headers.get("location")!).pathname).toBe("/login");
  });

  it("asking for a sign-in link never creates an account", () => {
    expect(readFileSync(`${SRC}/app/login/actions.ts`, "utf8")).toContain("shouldCreateUser: false");
  });
});

describe("criteria are checked on the server", () => {
  const stored = { ...EMPTY_CONFIG, categories: [{ name: "Planning", description: "Planning roles", function_tags: ["planning"] }], output: { ...EMPTY_CONFIG.output, verify_cap: 40 } };
  const writes: unknown[] = [];
  const row = (data: unknown) => ({ select: () => ({ maybeSingle: async () => ({ data, error: null }) }) });
  const db = { from: (t: string) => row(t === "criteria" ? { config: stored, version: 1 } : { version: 1 }), rpc: async (...a: unknown[]) => { writes.push(a); return { data: null, error: null }; } };
  const save = (input: unknown) => saveCriteria(db as never, "00000000-0000-4000-8000-00000000000a", input, { version: 1, confirmed: true, llm: null });
  const form = toForm(stored);

  it.each([
    ["nothing", undefined],
    ["a string", "drop table criteria"],
    ["an array", []],
    ["a level list that is empty", { ...form, levels: [] }],
    ["an unknown employment type", { ...form, employment: ["forever"] }],
    ["a pay floor with markup", { ...form, payFloor: "<script>" }],
    ["an enormous description", { ...form, categories: [{ name: "Planning", description: "x".repeat(100_000), enabled: true }] }],
    ["thirteen categories", { ...form, categories: Array.from({ length: 13 }, (_, i) => ({ name: `C${i}`, description: "d", enabled: true })) }],
  ])("refuses %s and writes nothing", async (_name, input) => {
    writes.length = 0;
    expect(await save(input)).toHaveProperty("error");
    expect(writes).toEqual([]);
  });

  it("ignores extra fields, so a crafted form can't raise limits or add tags", async () => {
    writes.length = 0;
    vi.stubEnv("WEB_WRITE_SECRET", "test-only-secret-".repeat(3));
    const crafted = { ...form, payFloor: "90000", output: { verify_cap: 100000 }, hard: { pay_floor: 1 }, categories: [{ ...form.categories[0], function_tags: ["everything"] }] };
    expect(await save(crafted)).toEqual({ saved: true });
    const [, args] = writes[0] as [string, { p_payload: string }];
    const sent = JSON.parse(args.p_payload).config;
    expect(sent.output.verify_cap).toBe(40);
    expect(sent.hard.pay_floor).toBe(90000);
    expect(sent.categories[0].function_tags).toEqual(["planning"]);
  });
});
