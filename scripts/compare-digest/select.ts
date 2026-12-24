/** Run one ref's delivery selection against a local copy. Copied into that ref's apps/worker by run.sh, so it imports that ref's code. */
import { writeFileSync } from "node:fs";
import { candidateYoe, ParsedProfile } from "@job-radar/core";
import { connect } from "./src/db.js";
import { deliverUser, type TraceRow } from "./src/deliver.js";

const now = new Date(process.env.COMPARE_NOW!);
const pool = connect(process.env.COMPARE_DB);
const users = (await pool.query<{ id: string; email: string; resume_text: string; parsed_profile: unknown }>(
  "select u.id, u.email, p.resume_text, p.parsed_profile from users u join profiles p on p.user_id=u.id order by u.email")).rows;

const out = [];
for (const u of users) {
  let trace: TraceRow[] = [];
  const res = await deliverUser(pool, u.id, {
    now, preview: true, from: "compare@example.test", unsubBase: "https://example.test/unsubscribe", unsubSecret: "compare-only",
    mailer: { send: async () => ({ id: "not-sent" }) }, alert: async (s: string) => console.error(s),
    resolveUrl: async () => null, checkLink: async () => true, onTrace: (rows) => { trace = rows; },
  });
  out.push({ email: u.email, yoe: candidateYoe(u.resume_text, ParsedProfile.parse(u.parsed_profile), now), outcome: res.outcome, newCount: res.newCount, stillOpenCount: res.stillOpenCount, trace });
}
writeFileSync(process.env.COMPARE_OUT!, JSON.stringify(out, null, 1));
await pool.end();
