import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HostGate, Http, HttpError } from "./http.js";
import { parseSources } from "./sources.js";
import { dedupeKey, htmlToText } from "./text.js";

describe("Http", () => {
  const mk = (statuses: number[]) => {
    let i = 0;
    const sleeps: number[] = [];
    const http = new Http({
      delayMs: 0, sleep: async (ms) => void sleeps.push(ms),
      fetchImpl: (async () => new Response("{}", { status: statuses[Math.min(i++, statuses.length - 1)]! })) as typeof fetch,
    });
    return { http, sleeps, count: () => i };
  };
  it("retries 5xx/429 with backoff then succeeds", async () => {
    const { http, sleeps, count } = mk([503, 429, 200]);
    await http.getJson("https://x.test");
    expect(count()).toBe(3);
    expect(sleeps.filter((s) => s > 0)).toEqual([1000, 2000]);
  });
  it("does not retry 4xx", async () => {
    const { http, count } = mk([404]);
    await expect(http.getJson("https://x.test")).rejects.toThrow(/404/);
    expect(count()).toBe(1);
  });
  it("gives up after retries", async () => {
    const { http, count } = mk([500]);
    await expect(http.getJson("https://x.test")).rejects.toThrow(/500/);
    expect(count()).toBe(4);
  });
});

describe("secrets never reach errors", () => {
  it("HttpError redacts credential query params", async () => {
    const http = new Http({ delayMs: 0, sleep: async () => {}, retries: 0, fetchImpl: (async () => new Response("x", { status: 404 })) as typeof fetch });
    const err = (await http.getJson("https://api.example.test/s?app_id=ID123&app_key=KEY456&what=x&token=T789").catch((e) => e)) as HttpError;
    expect(String(err.message) + err.url).not.toMatch(/ID123|KEY456|T789/);
    expect(err.message).toContain("what=x");
  });
});

describe("text", () => {
  it("htmlToText strips tags, keeps list structure, decodes entities (incl. double-escaped)", () => {
    expect(htmlToText("<p>A &amp; B</p><ul><li>one</li><li>two</li></ul>")).toBe("A & B\n\n- one\n- two");
    expect(htmlToText("&lt;p&gt;x&amp;nbsp;y&lt;/p&gt;", { escaped: true })).toBe("x y");
  });
  it("dedupeKey normalizes case, punctuation, whitespace", () => {
    expect(dedupeKey("Acme, Inc.", "Sr. Analyst — Credit", "Chicago, IL")).toBe(dedupeKey("acme inc", "sr analyst credit", "chicago il"));
    expect(dedupeKey("A", "B", null)).toBe("a|b|");
  });
});

describe("parseSources (data/sources.yaml)", () => {
  it("every sources*.yaml parses: no name split by an unquoted comma", () => {
    const dir = new URL("../../../data/", import.meta.url);
    for (const f of readdirSync(dir).filter((n) => /^sources.*\.yaml$/.test(n))) expect(() => parseSources(readFileSync(new URL(f, dir), "utf8")), f).not.toThrow();
    expect(() => parseSources("greenhouse:\n  - {name: A (x, y), token: a, verified: true}\n")).toThrow(/null-valued keys/);
  });
  const seeds = parseSources(readFileSync(new URL("../../../data/sources.yaml", import.meta.url), "utf8"));
  it("seeds only verified entries with unique keys and tags", () => {
    expect(seeds.length).toBeGreaterThanOrEqual(18);
    expect(new Set(seeds.map((s) => s.key)).size).toBe(seeds.length);
    expect(seeds.every((s) => s.tags.length > 0)).toBe(true);
  });
  it("a seed can switch a source off (enabled: false) and omits the field otherwise", () => {
    const by = Object.fromEntries(seeds.map((s) => [s.key, s]));
    expect(by["adzuna:example-search"]!.enabled).toBe(true);
    expect(parseSources("adzuna:\n  - {key: x, enabled: false, queries: [a]}")[0]!.enabled).toBe(false);
    expect("enabled" in by["workday:golubcapital"]!).toBe(false);
    expect(by["workday:antares"]).toMatchObject({ enabled: false, blocked: true });
  });
  it("keys: Harris Williams uses its slug; Houlihan Lokey keeps multi-site; adzuna is an aggregator source", () => {
    const by = Object.fromEntries(seeds.map((s) => [s.key, s]));
    expect(by["workday:harriswilliams"]).toBeDefined();
    expect((by["workday:hl"]!.config as any).sites).toEqual(["Corporate", "Lateral", "Campus"]);
    expect(by["adzuna:example-search"]!.type).toBe("adzuna");
    expect(by["adzuna:example-search"]!.tags).toContain("example");
    expect(by["paylocity:monroe"]).toBeDefined();
  });
});

describe("Http rate limiting", () => {
  it("Workday hosts fail fast: 2 throttled retries, not 5", async () => {
    let n = 0;
    const http = new Http({ delayMs: 0, sleep: async () => {}, fetchImpl: (async () => { n++; return new Response("{}", { status: 429 }); }) as typeof fetch });
    await expect(http.postJson("https://contoso.wd3.myworkdayjobs.com/wday/cxs/contoso/X/jobs", {})).rejects.toThrow(/429/);
    expect(n).toBe(3);
    n = 0;
    await expect(http.getJson("https://api.example.test/x")).rejects.toThrow(/429/);
    expect(n).toBe(6);
  });
  it("an HTML page where JSON was asked for (Workday's block page, served with a 200) backs off like a 429 and is counted", async () => {
    let n = 0; const sleeps: number[] = [];
    const http = new Http({ delayMs: 0, sleep: async (ms) => void sleeps.push(ms), fetchImpl: (async () => (++n < 3 ? new Response("<!DOCTYPE html><html>blocked</html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }) : new Response('{"ok":1}', { status: 200, headers: { "content-type": "application/json" } }))) as typeof fetch });
    expect(await http.postJson("https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/Ext/jobs", {})).toEqual({ ok: 1 });
    expect(http.counts).toEqual({ requests: 3, throttled: 2 });
    expect(sleeps.filter((ms) => ms >= 2000)).toHaveLength(2);
    expect(await http.getText("https://x.test/page")).toBeDefined();                         // getText expects HTML: never a throttle
  });
  it("429: exponential backoff, Retry-After honored, gives up after rateLimitRetries", async () => {
    const sleeps: number[] = []; let n = 0;
    const http = new Http({ delayMs: 0, rateLimitRetries: 3, sleep: async (ms) => void sleeps.push(ms), fetchImpl: (async () => { n++; return new Response("{}", { status: 429, headers: n === 2 ? { "Retry-After": "7" } : {} }); }) as typeof fetch });
    await expect(http.getJson("https://x.test/x")).rejects.toThrow(/429/);
    expect(n).toBe(4);
    expect(sleeps.filter((s) => s > 0)).toEqual([2000, 7000, 8000]);       // 2s, Retry-After 7s, 2s*2^2
  });
  it("same host: one request at a time with a gap; a 429 puts the whole Workday family on cooldown", async () => {
    let clock = 0; const log: string[] = [];
    const gate = new HostGate(() => clock);
    const sleep = async (ms: number) => { clock += ms; };
    let inflight = 0, maxInflight = 0;
    const mkHttp = (status: number) => new Http({ gate, delayMs: 100, sleep, fetchImpl: (async (u: string) => { inflight++; maxInflight = Math.max(maxInflight, inflight); log.push(`${clock} ${new URL(u).hostname}`); await Promise.resolve(); inflight--; return new Response("{}", { status }); }) as unknown as typeof fetch });
    const h = mkHttp(200);
    await Promise.all([h.getJson("https://a.wd1.myworkdayjobs.com/1"), h.getJson("https://a.wd1.myworkdayjobs.com/2"), h.getJson("https://a.wd1.myworkdayjobs.com/3")]);
    expect(maxInflight).toBe(1);                                            // sequential per tenant
    const t = log.map((l) => Number(l.split(" ")[0]));
    expect(t[1]! - t[0]!).toBeGreaterThanOrEqual(1500);                     // Workday gap
    // a 429 on tenant a cools tenant b too
    let first = true;
    const hot = new Http({ gate, delayMs: 0, sleep, fetchImpl: (async () => { if (first) { first = false; return new Response("{}", { status: 429, headers: { "Retry-After": "10" } }); } return new Response("{}", { status: 200 }); }) as typeof fetch });
    const before = clock;
    await hot.getJson("https://a.wd1.myworkdayjobs.com/x");
    const b = mkHttp(200); log.length = 0;
    await b.getJson("https://b.wd5.myworkdayjobs.com/y");
    expect(Number(log[0]!.split(" ")[0]) - before).toBeGreaterThanOrEqual(0);
    expect(clock - before).toBeGreaterThanOrEqual(10_000);
  });
});
