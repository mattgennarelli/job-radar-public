/** Entirely fictional people, employers and jobs. Never put anything here that came from a real user. */
import type { PostingFacts } from "@job-radar/core";
import type pg from "pg";

export interface Person { key: string; email: string; resume: readonly string[] }
export const PEOPLE: readonly Person[] = [
  { key: "alex", email: "alex@example.test", resume: ["Alex Rivera", "EXPERIENCE", "Planning Analyst | Northwind Foods — Jul 2024 – Present", "• Built weekly demand forecasts in Excel for 200 products", "• Wrote the monthly inventory review for site managers", "EDUCATION", "Lakeside University — BS Supply Chain, May 2024"] },
  { key: "sam", email: "sam@example.test", resume: ["Sam Okafor", "EXPERIENCE", "Software Engineer | Bluefin Labs — Jan 2025 – Present", "• Shipped a TypeScript service that calls a language model", "EDUCATION", "Harbor State — BS Computer Science, Dec 2024"] },
];

const COMPANIES = ["Contoso Foods", "Fabrikam Freight", "Tailspin Retail", "Adventure Works", "Litware Manufacturing", "Proseware Group"];
const TITLES = ["Demand Planner", "Supply Planning Associate", "Inventory Analyst", "Logistics Analyst", "Procurement Associate"];
const CITIES = [{ city: "Springfield", state: "IL" }, { city: "Riverton", state: "NY" }, { city: "Lakeview", state: "CA" }];
const CATEGORIES = ["Planning", "Procurement"];

const CONFIG = {
  hard: { locations: [], location_mode: "anywhere", workplace_allowed: ["onsite", "hybrid", "remote"], employment_types: ["full_time"], seniority_excluded: ["intern"], pay_floor: null, max_yoe_required: 3 },
  rank: { missing_required_penalty: 0.85, missing_required_floor: 0.4 },
  categories: CATEGORIES.map((name) => ({ name, description: `${name} roles`, function_tags: [name.toLowerCase().replace(" ", "_")] })),
  category_mode: { type: "weight", weights: {} },
  output: { daily_max: 10, deliver_at: "07:00", timezone: "America/Chicago", channels: ["email", "dashboard"], include_search_summary: true },
};

export async function insertFakeData(db: pg.Client, userIds: Record<string, string>, perUser = 27, people: readonly Person[] = PEOPLE): Promise<void> {
  const source = (await db.query<{ id: number }>("insert into sources (name, type) values ('fake:demo', 'greenhouse') on conflict (name) do update set type = excluded.type returning id")).rows[0]!.id;
  for (const [n, person] of people.entries()) {
    const id = userIds[person.key]!;
    await db.query("delete from users where id = $1", [id]);
    await db.query("delete from postings where id like $1", [`fake:${person.key}:%`]);       // safe to re-run
    await db.query("insert into users (id, email, timezone) values ($1, $2, 'America/Chicago')", [id, person.email]);
    await db.query("insert into profiles (user_id, resume_text) values ($1, $2)", [id, person.resume.join("\n")]);
    await db.query("insert into criteria (user_id, config) values ($1, $2)", [id, CONFIG]);
    for (let i = 0; i < perUser; i++) {
      const posting = `fake:${person.key}:${i}`;
      const company = COMPANIES[(i + n * 3) % COMPANIES.length]!, title = `${TITLES[i % TITLES.length]!}${i >= TITLES.length * COMPANIES.length ? " II" : ""}`;
      const place = CITIES[i % CITIES.length]!, category = CATEGORIES[i % CATEGORIES.length]!;
      const requirements = [
        { text: "Forecasting in Excel", type: "required", kind: "skill", status: "met", cited: [{ line: 4, text: person.resume[3]! }], note: "" },
        { text: "1-3 years of analyst experience", type: "required", kind: "yoe", status: i % 3 === 0 ? "partial" : "met", cited: [{ line: 3, text: person.resume[2]! }], note: "About two years so far." },
        { text: "CPIM certification", type: "preferred", kind: "cert", status: "not_met", cited: [], note: "No certification is listed." },
        { text: "SQL", type: "required", kind: "tool", status: "unclear", cited: [], note: "The resume does not mention it." },
      ];
      const facts: PostingFacts = {
        seniority: "analyst", employment_type: "full_time", yoe_min: 1, yoe_max: 3, pay_min: i % 4 === 0 ? null : 85000 + i * 1000, pay_max: i % 4 === 0 ? null : 110000 + i * 1000,
        pay_period: i % 4 === 0 ? null : "year", pay_currency: "USD", locations: [{ ...place, country: "US" }], workplace: i % 3 === 0 ? "remote" : "hybrid", remote_scope: null, start_date: null, deadline: null,
        function_tags: [category.toLowerCase().replace(" ", "_")], requirements: requirements.map(({ text, type, kind }) => ({ text, type, kind })),
      } as PostingFacts;
      await db.query("insert into postings (id, source_id, company, title, url, posted, dedupe_key, closed_at, location) values ($1,$2,$3,$4,$5,$6,$1,$7,$8)",
        [posting, source, company, title, `https://jobs.example.test/${person.key}/${i}`, new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10), i === 5 ? new Date() : null, `${place.city}, ${place.state}`]);
      await db.query("insert into posting_extracts (posting_id, facts, model) values ($1,$2,'fake')", [posting, facts]);
      await db.query(
        "insert into matches (user_id, posting_id, filter_pass, score, verify_result, profile_version, criteria_version, delivered_at, digest_position) values ($1,$2,true,$3,$4,1,1,$5,$6)",
        [id, posting, 90 - i, JSON.stringify({ category, role_summary: `${title} supporting ${category.toLowerCase()} work at ${company}.`, fit: 70, requirements }),
          i === perUser - 1 ? null : new Date(Date.now() - Math.floor(i / 10) * 86_400_000), (i % 10) + 1]);   // the last one is never delivered
    }
  }
}
