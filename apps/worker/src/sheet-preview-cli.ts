/**
 * tsx src/sheet-preview-cli.ts --email=<user>   read-only: what the next Sheet sync would change for that user.
 * Needs DATABASE_URL and GOOGLE_SERVICE_ACCOUNT_JSON. Exit code 0 = the Sheet would not change.
 */
import { connect } from "./db.js";
import { installRedaction } from "./redact.js";
import { googleSheetsApi } from "./sheet.js";
import { previewSheetSync } from "./sheet-preview.js";

try { process.loadEnvFile(new URL("../../../.env", import.meta.url)); } catch { /* real env wins */ }
installRedaction();

const email = process.argv.find((a) => a.startsWith("--email="))?.slice(8);
if (!email || process.argv.length !== 3) { console.error("usage: sheet-preview-cli.ts --email=<user>"); process.exit(2); }
const account = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
if (!account) { console.error("GOOGLE_SERVICE_ACCOUNT_JSON is not set"); process.exit(2); }

const pool = connect();
try {
  const user = (await pool.query<{ id: string; sheet_id: string | null }>("select id, sheet_id from users where email=$1", [email])).rows[0];
  if (!user?.sheet_id) throw new Error("no user with that email has a Sheet");
  const p = await previewSheetSync(await googleSheetsApi(account), pool, user.id);
  console.log(JSON.stringify(p, null, 2));
  console.log(p.sheetUnchanged ? "RESULT: the Sheet would not change." : `RESULT: the Sheet WOULD change (${p.jobs.added.length} added, ${p.jobs.removed.length} removed, ${p.jobs.changed.length} cells, reordered: ${p.jobs.reordered}, details rewritten: ${p.detailsRewritten}).`);
  process.exitCode = p.sheetUnchanged ? 0 : 1;
} finally { await pool.end(); }
