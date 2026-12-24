/**
 * Live check for a rewritten Workday apply link: the public URL answers 200, and Workday's job API for that exact path returns the same
 * requisition ID the original link had. (The public page is a single-page app, so the ID lives in the API payload behind it.)
 */
export type Fetch = typeof fetch;

export function workdayParts(url: string): { host: string; tenant: string; site: string; tail: string; req: string } | null {
  const u = (() => { try { return new URL(url); } catch { return null; } })();
  if (!u || !/myworkday(?:jobs|site)\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^(?:\/[a-z]{2}(?:-[A-Z]{2})?)?(?:\/recruiting\/([^/]+))?\/([^/]+)\/job\/(.+)$/);
  if (!m) return null;
  const tail = m[3]!;                                            // "<location>/<title>_<REQ>"
  const req = tail.split("/").pop()!.match(/_([^_/]+)$/)?.[1];
  if (!req) return null;
  return { host: u.hostname, tenant: m[1] ?? u.hostname.split(".")[0]!, site: m[2]!, tail, req };
}

export async function verifyWorkdayLink(url: string, f: Fetch = fetch): Promise<boolean> {
  const p = workdayParts(url);
  if (!p) return false;
  const init = { headers: { "user-agent": "Mozilla/5.0 (compatible; job-radar/2.0)", accept: "application/json, text/html" }, signal: AbortSignal.timeout(10_000) };
  try {
    const page = await f(url, { ...init, redirect: "follow" });
    if (page.status !== 200) return false;
    const api = await f(`https://${p.host}/wday/cxs/${p.tenant}/${p.site}/job/${p.tail}`, init);
    if (api.status !== 200) return false;
    const body = await api.text();
    return body.includes(p.req);
  } catch { return false; }
}
