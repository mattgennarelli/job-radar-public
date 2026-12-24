import { HttpError } from "./http.js";
import { describe, expect, it } from "vitest";
import { fetchAdzuna } from "./fetchers/adzuna.js";
import { fetchAshby } from "./fetchers/ashby.js";
import { fetchGreenhouse } from "./fetchers/greenhouse.js";
import { fetchLever } from "./fetchers/lever.js";
import { fetchPaylocity, parsePaylocityPage, ShapeError } from "./fetchers/paylocity.js";
import { fetchWorkday, listWorkdaySplit } from "./fetchers/workday.js";
import { fetchPhenom } from "./fetchers/phenom.js";
import { fetchSuccessFactors, parseSearchPage } from "./fetchers/successfactors.js";
import { fetchOracle } from "./fetchers/oracle.js";
import { parseSources } from "./sources.js";
import { fakeHttp, fixture, jsonFixture } from "./testutil.js";

const noKnown = new Set<string>();

describe("greenhouse", () => {
  it("normalizes the fixture; url is the feed's absolute_url; HTML decoded", async () => {
    const raw = jsonFixture("greenhouse_jobs.json");
    const { http } = fakeHttp(() => ({ body: raw }));
    const r = await fetchGreenhouse({ name: "Northfield Partners", token: "northfield" }, { http, knownDetail: noKnown });
    expect(r.ok).toBe(true);
    expect(r.postings).toHaveLength(raw.jobs.length);
    expect(r.openIds).toHaveLength(raw.jobs.length);
    const p = r.postings[0]!;
    expect(p.id).toBe(`greenhouse:northfield:${raw.jobs[0].id}`);
    expect(p.url).toBe(raw.jobs[0].absolute_url);
    expect(p.description).toContain("Northfield Partners");
    expect(p.description).not.toMatch(/<\w+|&lt;|&amp;nbsp/);
    expect(p.viaAggregator).toBe(false);
  });
  it("a malformed response is a source error with no postings and no open set", async () => {
    const { http } = fakeHttp(() => ({ body: { nope: 1 } }));
    const r = await fetchGreenhouse({ name: "X", token: "x" }, { http, knownDetail: noKnown });
    expect(r.ok).toBe(false);
    expect(r.openIds).toBeNull();
  });
  it("HTTP 404 -> source error (not a crash)", async () => {
    const { http } = fakeHttp(() => undefined);
    const r = await fetchGreenhouse({ name: "X", token: "x" }, { http, knownDetail: noKnown });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/404/);
  });
});

describe("lever (synthetic fixture)", () => {
  it("maps fields, structured pay, hostedUrl", async () => {
    const { http } = fakeHttp(() => ({ body: jsonFixture("lever_postings.SYNTHETIC.json") }));
    const r = await fetchLever({ name: "Example", slug: "example" }, { http, knownDetail: noKnown });
    const p = r.postings[0]!;
    expect(p.id).toBe("lever:example:11111111-2222-3333-4444-555555555555");
    expect(p.url).toBe("https://jobs.lever.co/example/11111111-2222-3333-4444-555555555555");
    expect(p.location).toBe("Chicago, IL");
    expect(p.feedMeta.pay_text).toContain("120,000–150,000");
    expect(p.description).toContain("2+ years");
  });
});

describe("ashby (synthetic fixture)", () => {
  it("skips unlisted jobs, keeps feed url, carries pay/employment/workplace as feed meta", async () => {
    const { http, calls } = fakeHttp(() => ({ body: jsonFixture("ashby_board.SYNTHETIC.json") }));
    const r = await fetchAshby({ name: "Example", slug: "example" }, { http, knownDetail: noKnown });
    expect(calls[0]!.url).toContain("/posting-api/job-board/example");
    expect(r.postings.map((p) => p.title)).toEqual(["Forward Deployed Engineer", "Summer Intern"]);
    const p = r.postings[0]!;
    expect(p.url).toBe("https://jobs.ashbyhq.com/example/aaaa1111-0000-0000-0000-000000000001");
    expect(p.location).toBe("New York, NY; Remote - US");
    expect(p.feedMeta).toMatchObject({ pay_text: "$140K - $180K", employment_type: "FullTime", workplace: "Hybrid" });
    expect(r.postings[1]!.feedMeta.workplace).toBe("Remote");
  });
});

describe("API shapes (fictional postings)", () => {
  it("ashby: board maps to postings with feed urls, pay and workplace", async () => {
    const raw = jsonFixture("ashby_board.json");
    const { http } = fakeHttp(() => ({ body: raw }));
    const r = await fetchAshby({ name: "Lanternworks", slug: "lanternworks" }, { http, knownDetail: noKnown });
    expect(r.ok).toBe(true);
    expect(r.postings).toHaveLength(raw.jobs.length);
    for (const [i, p] of r.postings.entries()) {
      expect(p.url).toBe(raw.jobs[i].jobUrl);
      expect(p.description!.length).toBeGreaterThan(100);
      expect(p.feedMeta.employment_type).toBe(raw.jobs[i].employmentType);
    }
    expect(r.postings[0]!.feedMeta.pay_text).toMatch(/\$/);
  });
  it("lever: postings map to postings with hostedUrl", async () => {
    const raw = jsonFixture("lever_postings.json");
    const { http } = fakeHttp(() => ({ body: raw }));
    const r = await fetchLever({ name: "Quillfield", slug: "quillfield" }, { http, knownDetail: noKnown });
    expect(r.postings).toHaveLength(raw.length);
    for (const [i, p] of r.postings.entries()) {
      expect(p.url).toBe(raw[i].hostedUrl);
      expect(p.description!.length).toBeGreaterThan(100);
      expect(p.feedMeta.workplace).toBe(raw[i].workplaceType);
    }
  });
});

describe("paylocity", () => {
  const html = fixture("paylocity_monroe.html");
  it("parses a board page; url built only from JobId", async () => {
    const { http } = fakeHttp(() => ({ body: html }));
    const r = await fetchPaylocity({ name: "Fairlake Capital", slug: "fairlake", guid: "g" }, { http, knownDetail: noKnown });
    expect(r.ok).toBe(true);
    expect(r.scanned).toBe(9);
    for (const p of r.postings) expect(p.url).toBe(`https://recruiting.paylocity.com/Recruiting/Jobs/Details/${p.id.split(":").pop()}`);
  });
  it("shape change fails loudly instead of returning zero jobs", async () => {
    expect(() => parsePaylocityPage("<html>nothing</html>")).toThrow(ShapeError);
    expect(() => parsePaylocityPage('window.pageData = {"Jobs": 5};')).toThrow(/not a list/);
    expect(() => parsePaylocityPage('window.pageData = {"Jobs":[{"JobId":1}]};')).toThrow(/missing fields/);
    const { http } = fakeHttp(() => ({ body: "<html>redesigned</html>" }));
    const r = await fetchPaylocity({ name: "M", slug: "m", guid: "g" }, { http, knownDetail: noKnown });
    expect(r.ok).toBe(false);
  });
});

describe("adzuna (synthetic fixture)", () => {
  const creds = { appId: "id", appKey: "key" };
  it("redirect_url is the url; predicted salary is unknown; flagged aggregator; no open set; no salary_min in query", async () => {
    const { http, calls } = fakeHttp(() => ({ body: jsonFixture("adzuna_search.SYNTHETIC.json") }));
    const r = await fetchAdzuna({ name: "az", key: "chi", queries: ["private credit"], where: "Chicago", pages: 1 }, { http, knownDetail: noKnown }, creds);
    expect(calls[0]!.url).not.toContain("salary_min");
    expect(calls[0]!.url).toContain("/v1/api/jobs/us/search/1?");
    expect(r.openIds).toBeNull();
    const [a, b, c] = r.postings;
    expect(a!.url).toBe("https://www.adzuna.com/land/ad/4900000001?se=abc&v=123");
    expect(a!.title).toBe("Associate, Private Credit");
    expect(a!.feedMeta.pay_text).toBe("$110,000–$140,000 per year");
    expect(b!.feedMeta.pay_text).toBeUndefined();     // salary_is_predicted "1"
    expect(b!.description).toContain("Valuation & opinions");
    expect(c!.feedMeta.pay_text).toBeUndefined();
    expect(r.postings.every((p) => p.viaAggregator)).toBe(true);
  });
  it("employer searches: rotate across days under the cap, keep only that employer's results under our name; one failed search isn't fatal", async () => {
    const job = (id: string, company: string) => ({ id, title: "Analyst", company: { display_name: company }, location: { display_name: "Chicago, Cook County" }, redirect_url: `https://x/${id}`, description: "d" });
    const cfg2 = { name: "az", key: "e", wheres: ["Chicago", "New York"], max_calls: 2, employers: [{ name: "Acme", company: "Acme Inc", match: "^acme" }, { name: "Bolt", phrase: "Bolt", match: "^bolt" }] };
    const run = async (day: number) => {
      const f = fakeHttp((url) => (url.includes("where=New+York") && url.includes("what_phrase=Bolt") ? undefined : { body: { results: [job("1", "Acme Holdings"), job("2", "Other Co"), job("3", "Bolt LLC")] } }));
      const r = await fetchAdzuna(cfg2, { http: f.http, knownDetail: noKnown, now: new Date(day * 86_400_000) }, creds);
      return { r, urls: f.calls.map((x) => x.url ?? String(x)) };
    };
    const a = await run(0), b = await run(1);
    expect(a.urls).toHaveLength(2);
    expect(a.r.postings.map((p) => p.company)).toEqual(["Acme"]);
    expect(b.r.ok).toBe(true);
    expect(b.r.postings.map((p) => p.company)).toEqual(["Bolt"]);
    expect(b.r.warnings.join()).toMatch(/search "Bolt" failed/);
  });

  it("hard-caps HTTP calls (max_calls) and says so", async () => {
    const full = jsonFixture("adzuna_search.SYNTHETIC.json");
    const results = Array.from({ length: 50 }, (_, i) => ({ ...full.results[0], id: String(i) }));
    const { http, calls } = fakeHttp(() => ({ body: { results } }));
    const r = await fetchAdzuna({ name: "az", key: "chi", queries: ["a", "b", "c", "d", "e", "f"], pages: 2, max_calls: 12 }, { http, knownDetail: noKnown }, creds);
    expect(calls).toHaveLength(12);
    const small = fakeHttp(() => ({ body: { results } }));
    const r2 = await fetchAdzuna({ name: "az", key: "chi", queries: ["a", "b", "c", "d", "e", "f"], pages: 2, max_calls: 5 }, { http: small.http, knownDetail: noKnown }, creds);
    expect(small.calls).toHaveLength(5);
    expect(r2.warnings.join()).toMatch(/call cap 5/);
    expect(r.ok && r2.ok).toBe(true);
  });
  it("dedupes the same job across queries", async () => {
    const { http } = fakeHttp(() => ({ body: jsonFixture("adzuna_search.SYNTHETIC.json") }));
    const r = await fetchAdzuna({ name: "az", key: "chi", queries: ["a", "b"], pages: 1 }, { http, knownDetail: noKnown }, creds);
    expect(r.postings).toHaveLength(3);
  });
});

describe("workday", () => {
  const cfg = { name: "Cedar Point Holdings", host: "cedarpoint.wd1.myworkdayjobs.com", tenant: "cedarpoint", site: "External" };
  const list = jsonFixture("workday_list.json");
  const detail = jsonFixture("workday_detail.json");
  const handler = (total: number) => (url: string, init: RequestInit) => {
    if (init.method === "POST") {
      const { offset } = JSON.parse(init.body as string);
      return { body: { total, jobPostings: offset === 0 ? list.jobPostings : [] } };
    }
    return { body: detail };
  };

  it("lists, fetches detail for new postings, prefers the detail's externalUrl", async () => {
    const { http, calls } = fakeHttp(handler(20));
    const r = await fetchWorkday(cfg, { http, knownDetail: noKnown });
    expect(r.ok).toBe(true);
    expect(r.scanned).toBe(20);
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(20);
    expect(r.postings[0]!.url).toBe(detail.jobPostingInfo.externalUrl);
    expect(r.postings[0]!.description).toContain("Staff Accountant");
    expect(r.openIds).toHaveLength(20);
  });

  it("detail fetched ONCE: known postings are not re-fetched and carry no description", async () => {
    const known = new Set(["workday:cedarpoint:R8484", "workday:cedarpoint:R8507"]);
    const { http, calls } = fakeHttp(handler(20));
    const r = await fetchWorkday(cfg, { http, knownDetail: known });
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(18);
    const k = r.postings.find((p) => p.id === "workday:cedarpoint:R8484")!;
    expect(k.description).toBeNull();
    expect(k.url).toBe("https://cedarpoint.wd1.myworkdayjobs.com/en-US/External/job/Denver-CO/Staff-Accountant_R8484");
  });

  it("truncated listing (total > fetched) -> openIds null so nothing is closed", async () => {
    const { http } = fakeHttp(handler(105));
    const r = await fetchWorkday(cfg, { http, knownDetail: noKnown });
    expect(r.ok).toBe(true);
    expect(r.openIds).toBeNull();
  });

  it("replayed first page past the cap is detected: stops, dedupes, and the open set is untrusted", async () => {
    let pages = 0;
    const { http } = fakeHttp((url, init) => {
      if (init.method === "POST") { pages++; return { body: { total: 2500, jobPostings: list.jobPostings } }; }   // every offset returns page 1
      return { body: detail };
    });
    const r = await fetchWorkday(cfg, { http, knownDetail: noKnown });
    expect(pages).toBe(2);
    expect(r.scanned).toBe(20);
    expect(r.openIds).toBeNull();
  });

  it("a total at the ~2,000 cap is never trusted as complete", async () => {
    const { http } = fakeHttp((url, init) => (init.method === "POST" ? { body: { total: 2000, jobPostings: init.body && JSON.parse(init.body as string).offset === 0 ? list.jobPostings : [] } } : { body: detail }));
    const r = await fetchWorkday(cfg, { http, knownDetail: noKnown });
    expect(r.openIds).toBeNull();
  });

  it("detail_location_regex: out-of-scope listings are skipped without a detail fetch but stay in the open set", async () => {
    const { http, calls } = fakeHttp(handler(20));
    const r = await fetchWorkday({ ...cfg, detail_location_regex: "Denver" }, { http, knownDetail: noKnown });
    const denver = list.jobPostings.filter((j: any) => /Denver/.test(j.locationsText)).length;
    const multi = list.jobPostings.filter((j: any) => /^\d+ Locations?$/i.test(j.locationsText)).length;
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(denver + multi);
    expect(r.openIds).toHaveLength(20);
  });

  it("a listing without externalPath (placeholder rows on live tenants) is skipped with a warning, not a crash", async () => {
    const withBad = { ...list, jobPostings: [{ title: "Placeholder", locationsText: "Remote" }, ...list.jobPostings] };
    const { http } = fakeHttp((url, init) => (init.method === "POST" ? { body: { total: 21, jobPostings: JSON.parse(init.body as string).offset === 0 ? withBad.jobPostings : [] } } : { body: detail }));
    const r = await fetchWorkday(cfg, { http, knownDetail: noKnown });
    expect(r.ok).toBe(true);
    expect(r.warnings.some((w) => /without externalPath/.test(w))).toBe(true);
    expect(r.postings.length).toBeGreaterThan(0);
  });

  it("'N Locations' is unknown until the detail; exclude_location_regex drops other-company postings", async () => {
    const { http } = fakeHttp(handler(20));
    const r = await fetchWorkday({ ...cfg, exclude_location_regex: "Denver" }, { http, knownDetail: noKnown });
    expect(r.postings.every((p) => !/Denver/.test(p.location ?? ""))).toBe(true);
    expect(r.openIds).toHaveLength(20);   // excluded postings are still open at the source
  });

  it("one failed detail (404) is a warning, not a source failure; posting stays in the open set", async () => {
    let n = 0;
    const { http } = fakeHttp((url, init) => (init.method === "POST" ? handler(20)(url, init) : ++n === 1 ? undefined : { body: detail }));
    const r = await fetchWorkday(cfg, { http, knownDetail: noKnown });
    expect(r.ok).toBe(true);
    expect(r.warnings).toHaveLength(1);
    expect(r.postings).toHaveLength(19);
    expect(r.openIds).toHaveLength(20);
  });

  it("a throttled detail page is retried within the run; one that stays throttled is counted and left for the next sweep", async () => {
    const run = async (failures: number) => {
      let hits = 0;
      const base = fakeHttp((url, init) => (init.method === "POST" ? handler(20)(url, init) : { body: detail })).http;
      const http = Object.assign(Object.create(base), { pause: async () => {}, getJson: async (url: string) => { if (url.endsWith(first) && hits++ < failures) throw new HttpError(429, url); return detail; } });
      return fetchWorkday(cfg, { http, knownDetail: noKnown });
    };
    let first = "";
    const probe = fakeHttp((url, init) => (init.method === "POST" ? handler(20)(url, init) : (first ||= new URL(url).pathname.split("/").pop()!, { body: detail }))).http;
    await fetchWorkday(cfg, { http: probe, knownDetail: noKnown });
    const ok = await run(2);
    expect(ok).toMatchObject({ ok: true, detailFailed: 0 });
    expect(ok.postings).toHaveLength(20);
    const lost = await run(99);
    expect(lost).toMatchObject({ ok: true, detailFailed: 1 });
    expect(lost.postings).toHaveLength(19);
    expect(lost.openIds).toHaveLength(20);
  });

  it("broken tenant -> source error, no open set (never closes)", async () => {
    const { http } = fakeHttp(() => ({ body: { errorCode: "x" } }));
    const r = await fetchWorkday(cfg, { http, knownDetail: noKnown });
    expect(r.ok).toBe(false);
    expect(r.openIds).toBeNull();
  });
});

describe("workday facet split (tenants over the 2,000 cap)", () => {
  const cfg = { name: "Big Co", host: "big.wd1.myworkdayjobs.com", tenant: "big", site: "Careers", split_facet: "locationCountry" };
  const facets = [{ facetParameter: "locationMainGroup", values: [{ facetParameter: "locationCountry", descriptor: "Country", values: [{ descriptor: "United States", id: "us", count: 3 }, { descriptor: "India", id: "in", count: 9000 }, { descriptor: "Canada", id: "ca", count: 1 }] }] }];
  const jobs: Record<string, string[]> = { us: ["T_US1", "T_US2", "T_SH3"], ca: ["T_CA1", "T_SH3"] };
  const handler = (url: string, init: RequestInit) => {
    if (init.method !== "POST") return { body: { jobPostingInfo: { title: "T", jobDescription: "<p>d</p>", location: "X" } } };
    const b = JSON.parse(init.body as string);
    const id = b.appliedFacets?.locationCountry?.[0] as string | undefined;
    if (!id) return { body: { total: 2000, jobPostings: [{ title: "x", externalPath: "/job/x_R0" }], facets } };
    const list = jobs[id] ?? [];
    return { body: { total: list.length, jobPostings: b.offset === 0 ? list.map((r) => ({ title: r, externalPath: `/job/${r}`, locationsText: "L" })) : [], facets: [] } };
  };
  it("one query per facet value, union + dedupe, scoped values never queried, each under the cap", async () => {
    const { http, calls } = fakeHttp(handler);
    const r = await listWorkdaySplit({ http, knownDetail: noKnown }, { ...cfg, split_include_regex: "^(United States|Canada)$" }, "Careers");
    expect(r.items.map((i) => i.externalPath).sort()).toEqual(["/job/T_CA1", "/job/T_SH3", "/job/T_US1", "/job/T_US2"]);
    expect(r.splits.map((x) => `${x.split}=${x.got}/${x.total}`)).toEqual(["United States=3/3", "Canada=2/2"]);
    expect(r.complete).toBe(true);
    expect(calls.some((c) => c.body?.includes('"in"'))).toBe(false);
  });
  it("a split that is still capped makes the listing incomplete (never used to close postings)", async () => {
    const { http } = fakeHttp((u, i) => { const r = handler(u, i) as any; const b = JSON.parse((i.body as string) ?? "{}"); return b.appliedFacets?.locationCountry?.[0] === "us" ? { body: { total: 2000, jobPostings: [{ title: "a", externalPath: "/job/a_1" }], facets: [] } } : r; });
    const r = await fetchWorkday({ ...cfg, split_include_regex: "^United States$" } as any, { http, knownDetail: noKnown });
    expect(r.ok).toBe(true);
    expect(r.openIds).toBeNull();
    expect(r.warnings.join(" ")).toMatch(/CAPPED/);
  });
  it("fetchWorkday over a complete split yields the open set and reports per-split counts", async () => {
    const { http } = fakeHttp(handler);
    const r = await fetchWorkday({ ...cfg, split_include_regex: "^(United States|Canada)$" } as any, { http, knownDetail: noKnown });
    expect(r.openIds).toHaveLength(4);
    expect(r.warnings.join(" ")).toMatch(/United States=3\/3, Canada=2\/2/);
  });
});

describe("phenom", () => {
  const list = jsonFixture("phenom_list.json");
  const handler = (url: string, init: RequestInit) => {
    if (init.method === "POST") return { body: JSON.parse(init.body as string).from === 0 ? list : { refineSearch: { totalHits: 3, data: { jobs: [] } } } };
    return { body: fixture("phenom_job.html") };
  };
  it("lists via the widgets API, takes the description from the job page's embedded JSON, url built from the job id", async () => {
    const { http } = fakeHttp(handler);
    const r = await fetchPhenom({ name: "Harbor Peak", host: "careers.harborpeak.example", slug: "harborpeak" }, { http, knownDetail: noKnown });
    expect(r.ok).toBe(true);
    expect(r.scanned).toBe(3);
    const j = list.refineSearch.data.jobs[0];
    const p = r.postings[0]!;
    expect(p.id).toBe(`phenom:harborpeak:${j.jobSeqNo}`);
    expect(p.url).toBe(`https://careers.harborpeak.example/global/en/job/${j.jobSeqNo}`);
    expect(p.posted).toBe(j.postedDate.slice(0, 10));
    expect(p.location).toContain(j.location.split(",")[0]);
    expect(p.description).toMatch(/Harbor Peak Advisors/);
    expect(r.openIds).toHaveLength(3);
  });
  it("known postings are not re-fetched; a short listing never yields an open set", async () => {
    const j = list.refineSearch.data.jobs[0];
    const { http, calls } = fakeHttp(handler);
    const r = await fetchPhenom({ name: "Harbor Peak", host: "careers.harborpeak.example", slug: "harborpeak" }, { http, knownDetail: new Set([`phenom:harborpeak:${j.jobSeqNo}`]) });
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);
    expect(r.postings[0]!.description).toBeNull();
    const short = fakeHttp((u, i) => (i.method === "POST" ? { body: { refineSearch: { totalHits: 50, data: { jobs: JSON.parse(i.body as string).from === 0 ? list.refineSearch.data.jobs : [] } } } } : { body: fixture("phenom_job.html") }));
    expect((await fetchPhenom({ name: "Harbor Peak", host: "careers.harborpeak.example", slug: "harborpeak" }, { http: short.http, knownDetail: noKnown })).openIds).toBeNull();
  });
  it("a malformed response is a source error", async () => {
    const { http } = fakeHttp(() => ({ body: { nope: 1 } }));
    const r = await fetchPhenom({ name: "Harbor Peak", host: "careers.harborpeak.example", slug: "harborpeak" }, { http, knownDetail: noKnown });
    expect(r.ok).toBe(false);
    expect(r.openIds).toBeNull();
  });
});

describe("successfactors", () => {
  const search = fixture("successfactors_search.html");
  const handler = (url: string) => (url.includes("/search/") ? { body: url.includes("startrow=0") ? search : "<html></html>" } : { body: fixture("successfactors_job.html") });
  it("parses rows, ids, locations and the result total", () => {
    const { rows, total } = parseSearchPage(search);
    expect(total).toBe(3);
    expect(rows).toHaveLength(3);
    expect(rows[0]!.id).toMatch(/^\d+$/);
    expect(rows[0]!.location).toMatch(/, US/);
  });
  it("enumerates per country, fetches job pages, builds absolute urls, normalizes the posted date", async () => {
    const { http, calls } = fakeHttp(handler);
    const r = await fetchSuccessFactors({ name: "Meridian Grove", host: "careers.meridiangrove.example", path: "meridian", slug: "meridian", countries: ["US"] }, { http, knownDetail: noKnown });
    expect(r.ok).toBe(true);
    expect(r.postings).toHaveLength(3);
    expect(r.postings[0]!.url).toMatch(/^https:\/\/careers\.meridiangrove\.example\/meridian\/job\//);
    expect(r.postings[0]!.posted).toBe("2026-11-08");
    expect(r.postings[0]!.description).toMatch(/Claims Advisory/);
    expect(calls[0]!.url).toContain("optionsFacetsDD_country=US");
    expect(r.openIds).toHaveLength(3);
  });
  it("a listing shorter than the site's total never yields an open set", async () => {
    const { http } = fakeHttp((u) => (u.includes("/search/") ? { body: u.includes("startrow=0") ? search.replace(/of <b>3<\/b>/, "of <b>99</b>") : "<html></html>" } : { body: fixture("successfactors_job.html") }));
    const r = await fetchSuccessFactors({ name: "Meridian Grove", host: "careers.meridiangrove.example", path: "meridian", slug: "meridian" }, { http, knownDetail: noKnown });
    expect(r.openIds).toBeNull();
  });
});

describe("oracle recruiting cloud (fictional postings in the API's shape)", () => {
  const list = jsonFixture("oracle_gt_list.json");          // 3 requisitions, TotalJobsCount 165
  const detail = jsonFixture("oracle_gt_detail.json");
  const withTotal = (n: number) => ({ ...list, items: [{ ...list.items[0], TotalJobsCount: n }] });
  const empty = { ...list, items: [{ ...list.items[0], requisitionList: [] }] };
  const handler = (total: number) => (url: string) =>
    url.includes("recruitingCEJobRequisitions?") ? { body: url.includes("offset=0,") ? withTotal(total) : empty } : url.includes("recruitingCEJobRequisitionDetails") ? { body: detail } : undefined;
  const cfg = { name: "Alder Row", host: "abcd.fa.us2.oraclecloud.com", slug: "alderrow", site: "CX_1" };

  it("lists the site, fetches detail, builds the candidate-experience job url; complete listing -> openIds", async () => {
    const { http, calls } = fakeHttp(handler(3));
    const r = await fetchOracle(cfg, { http, knownDetail: noKnown });
    expect(r.ok).toBe(true);
    expect(r.postings).toHaveLength(3);
    const p = r.postings.find((x) => x.id === "oracle:alderrow:116382")!;
    expect(p.title).toBe("Client Onboarding Senior Associate");
    expect(p.url).toBe("https://abcd.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/116382");
    expect(p.location).toBe("Philadelphia, PA, United States; Washington, DC, United States");    // primary + secondary
    expect(p.posted).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(p.description!.length).toBeGreaterThan(200);
    expect(p.description).not.toMatch(/<\/?(p|div|strong)>/);
    expect(p.feedMeta.employment_type).toBe("Full time");
    expect(r.openIds).toHaveLength(3);
    expect(calls[0]!.url).toContain("finder=findReqs;siteNumber=CX_1,limit=100,offset=0");
  });

  it("cached postings skip the detail call", async () => {
    const { http, calls } = fakeHttp(handler(3));
    const r = await fetchOracle(cfg, { http, knownDetail: new Set(["oracle:alderrow:116382", "oracle:alderrow:116383", "oracle:alderrow:116405"]) });
    expect(r.postings.every((p) => p.description === null)).toBe(true);
    expect(calls.filter((c) => c.url.includes("Details"))).toHaveLength(0);
  });

  it("a listing shorter than TotalJobsCount never closes postings (openIds null)", async () => {
    const { http } = fakeHttp(handler(165));
    const r = await fetchOracle(cfg, { http, knownDetail: noKnown });
    expect(r.ok).toBe(true);
    expect(r.openIds).toBeNull();
    expect(r.warnings.join(" ")).toMatch(/incomplete/);
  });

  it("a failed or reshaped list call fails the source with openIds null", async () => {
    for (const h of [() => undefined, () => ({ body: { items: [{ nope: 1 }] } }), () => ({ status: 500, body: "x" })]) {
      const { http } = fakeHttp(h as never);
      const r = await fetchOracle(cfg, { http, knownDetail: noKnown });
      expect(r.ok).toBe(false);
      expect(r.openIds).toBeNull();
    }
  });

  it("a server error on a detail call fails the source (never a partial open set)", async () => {
    const { http } = fakeHttp((u) => (u.includes("Details") ? { status: 503, body: "x" } : handler(3)(u)));
    const r = await fetchOracle(cfg, { http, knownDetail: noKnown });
    expect(r.ok).toBe(false);
    expect(r.openIds).toBeNull();
  });

  it("several sites: a requisition on both is one posting", async () => {
    const { http } = fakeHttp(handler(3));
    const r = await fetchOracle({ ...cfg, site: undefined, sites: ["A", "B"] } as never, { http, knownDetail: noKnown });
    expect(r.postings).toHaveLength(3);
    expect(r.openIds).toHaveLength(3);
  });

  it("parses from sources yaml only when verified", () => {
    const seeds = parseSources("oracle:\n  - {name: GT, host: h, slug: gt, site: CX_1, verified: true}\n  - {name: X, host: h, slug: x, site: CX_1}\n");
    expect(seeds.map((s) => [s.key, s.type])).toEqual([["oracle:gt", "oracle"]]);
  });
});

describe("incremental paging (newest-first boards between weekly full sweeps)", () => {
  // synthetic Workday board: 5 pages of 20, newest first; ids R0..R99
  const wd = { name: "Acme", host: "acme.wd1.myworkdayjobs.com", tenant: "acme", site: "Ext" };
  const job = (i: number, loc = "Chicago, IL") => ({ title: `Role ${i}`, externalPath: `/job/x/Role-${i}_R${i}`, locationsText: loc, postedOn: "Posted Today" });
  const board = (n = 100, loc?: (i: number) => string) => (url: string, init: RequestInit) => {
    if (init.method === "POST") { const { offset, limit } = JSON.parse(init.body as string); return { body: { total: n, jobPostings: Array.from({ length: Math.max(0, Math.min(limit, n - offset)) }, (_, k) => job(offset + k, loc?.(offset + k))) } }; }
    return { body: { jobPostingInfo: { title: "t", jobDescription: "<p>d</p>" } } };
  };
  const ids = (from: number, to: number) => new Set(Array.from({ length: to - from }, (_, k) => `workday:acme:R${from + k}`));

  it("workday: stops at the first page with nothing new, fetches detail only for the new ones, closes nothing", async () => {
    const { http, calls } = fakeHttp(board());
    const known = ids(5, 100);                                                   // R0-R4 are new (top of page 1)
    const r = await fetchWorkday(wd, { http, knownDetail: known, incremental: true, knownIds: known });
    expect(r.ok).toBe(true);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);           // page 1 (new ones) + page 2 (all known) -> stop; full sweep would be 5
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(5);
    expect(r.openIds).toBeNull();
    const full = fakeHttp(board());
    const f = await fetchWorkday(wd, { http: full.http, knownDetail: known });
    expect(full.calls.filter((c) => c.method === "POST")).toHaveLength(5);
    expect(f.openIds).toHaveLength(100);                                         // only the full sweep vouches for the open set
  });
  it("workday: a page of out-of-scope listings counts as known (never stored, so never 'known' by id)", async () => {
    const { http, calls } = fakeHttp(board(100, (i) => (i < 20 ? "Chicago, IL" : "Toronto, ON")));
    const known = ids(0, 20);
    await fetchWorkday({ ...wd, detail_location_regex: "Chicago" }, { http, knownDetail: known, incremental: true, knownIds: known });
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });
  it("oracle: incremental stops after an all-known page and closes nothing", async () => {
    const reqs = (off: number) => Array.from({ length: Math.max(0, Math.min(100, 250 - off)) }, (_, k) => ({ Id: String(1000 + off + k), Title: `R${off + k}`, PrimaryLocation: "Chicago" }));
    const { http, calls } = fakeHttp((url) => url.includes("recruitingCEJobRequisitions?")
      ? { body: { items: [{ TotalJobsCount: 250, requisitionList: reqs(Number(/offset=(\d+)/.exec(url)![1])) }] } } : { body: { items: [{ ExternalDescriptionStr: "d" }] } });
    const known = new Set(Array.from({ length: 250 }, (_, k) => `oracle:gt:${1000 + k}`));
    const r = await fetchOracle({ name: "GT", host: "h.oraclecloud.com", slug: "gt", site: "CX_1" }, { http, knownDetail: known, incremental: true, knownIds: known });
    expect(calls.filter((c) => c.url.includes("recruitingCEJobRequisitions?"))).toHaveLength(1);
    expect(r.openIds).toBeNull();
    expect(r.warnings.join()).not.toMatch(/incomplete/);
  });
  it("phenom + successfactors: incremental stops early and never returns an open set", async () => {
    const ph = fakeHttp((url, init) => init.method === "POST"
      ? { body: { refineSearch: { totalHits: 30, data: { jobs: Array.from({ length: Math.min(10, 30 - JSON.parse(init.body as string).from) }, (_, k) => ({ jobSeqNo: `J${JSON.parse(init.body as string).from + k}`, title: "t", location: "NY" })) } } } }
      : { body: "<html></html>" });
    const knownPh = new Set(Array.from({ length: 30 }, (_, k) => `phenom:harborpeak:J${k}`));
    const p = await fetchPhenom({ name: "Harbor Peak", host: "careers.harborpeak.example", slug: "harborpeak" } as never, { http: ph.http, knownDetail: knownPh, incremental: true, knownIds: knownPh });
    expect(ph.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(p.openIds).toBeNull();
    const sfPage = fixture("successfactors_search.html");
    const sf = fakeHttp((url) => (url.includes("/search/") ? { body: sfPage } : { body: "<html></html>" }));
    const rows = parseSearchPage(sfPage).rows;
    const knownSf = new Set(rows.map((r) => `successfactors:meridian:${r.id}`));
    const s = await fetchSuccessFactors({ name: "Meridian Grove", host: "careers.meridiangrove.example", path: "meridian", slug: "meridian" } as never, { http: sf.http, knownDetail: knownSf, incremental: true, knownIds: knownSf });
    expect(sf.calls.filter((c) => c.url.includes("/search/"))).toHaveLength(1);
    expect(s.openIds).toBeNull();
  });
});
