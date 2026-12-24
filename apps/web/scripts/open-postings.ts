/** Open fictional postings nobody has been matched to, with enough text to grade: what a new sign-up's first matches come from. Adds only; safe to re-run. */
import type { PostingFacts } from "@job-radar/core";
import type pg from "pg";

const COMPANIES = ["Contoso Foods", "Fabrikam Freight", "Tailspin Retail", "Adventure Works", "Litware Manufacturing", "Proseware Group"];
const CITIES = [{ city: "Springfield", state: "IL" }, { city: "Riverton", state: "NY" }, { city: "Lakeview", state: "CA" }];
const TITLES = ["Demand Planning Analyst", "Supply Planner", "Inventory Planning Analyst", "Procurement Analyst", "Buyer"];
const ASKS = [
  ["Demand forecasting in Excel", "skill"], ["Bachelor's degree in supply chain, business or similar", "degree"], ["1-3 years in planning or analysis", "yoe"],
  ["SQL for reporting", "tool"], ["Experience with an ERP system", "tool"], ["Clear written communication with site managers", "skill"],
] as const;

export async function insertOpenPostings(db: pg.Client, n = 30): Promise<void> {
  const source = (await db.query<{ id: number }>("insert into sources (name, type) values ('fake:demo', 'greenhouse') on conflict (name) do update set type = excluded.type returning id")).rows[0]!.id;
  for (let i = 0; i < n; i++) {
    const company = COMPANIES[i % COMPANIES.length]!, title = TITLES[i % TITLES.length]!, place = CITIES[i % CITIES.length]!;
    const category = i % 5 >= 3 ? "procurement" : "planning";
    const reqs = [ASKS[i % ASKS.length]!, ASKS[(i + 1) % ASKS.length]!, ASKS[(i + 3) % ASKS.length]!];
    const facts: PostingFacts = {
      seniority: "analyst", employment_type: "full_time", yoe_min: 1, yoe_max: 3, pay_min: 70000 + i * 1000, pay_max: 90000 + i * 1000, pay_period: "year", pay_currency: "USD",
      locations: [{ ...place, country: "US" }], workplace: i % 2 ? "remote" : "hybrid", remote_scope: null, start_date: null, deadline: null, function_tags: [category],
      requirements: reqs.map(([text, kind]) => ({ text, type: "required", kind })),
    } as PostingFacts;
    const work = category === "planning" ? "build weekly demand forecasts, set inventory targets and write the monthly review for site managers" : "run purchase orders, compare supplier quotes and track delivery performance";
    const description = `${company} is hiring a ${title} in ${place.city}. You will ${work}. Requirements: ${reqs.map(([t]) => t).join("; ")}.`;
    await db.query("insert into postings (id, source_id, company, title, location, url, posted, description, dedupe_key) values ($1,$2,$3,$4,$5,$6,current_date - $7::int,$8,$1) on conflict (id) do update set last_seen = now(), closed_at = null",
      [`fake:open:${i}`, source, company, title, `${place.city}, ${place.state}`, `https://jobs.example.test/open/${i}`, i % 14, description]);
    await db.query("insert into posting_extracts (posting_id, facts, model) values ($1,$2,'fake') on conflict (posting_id) do nothing", [`fake:open:${i}`, facts]);
  }
}
