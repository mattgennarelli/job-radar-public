import { readFileSync } from "node:fs";
import { Http } from "./http.js";

export const fixture = (name: string) => readFileSync(new URL(`../../../data/fixtures/${name}`, import.meta.url), "utf8");
export const jsonFixture = <T = any>(name: string): T => JSON.parse(fixture(name));

type Handler = (url: string, init: RequestInit) => { status?: number; body: unknown } | undefined;

/** Http with a fake network: no sleeping, handlers answer by URL. Records every request. */
export function fakeHttp(handler: Handler) {
  const calls: { url: string; method: string; body?: string }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, method: init.method ?? "GET", body: init.body as string | undefined });
    const r = handler(url, init);
    if (!r) return new Response("not found", { status: 404 });
    const body = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return new Response(body, { status: r.status ?? 200 });
  }) as typeof fetch;
  const http = new Http({ fetchImpl, delayMs: 0, sleep: async () => {} });
  return { http, calls };
}
