/**
 * What the next Sheet sync WOULD change, without changing anything. Runs the real sync with every write intercepted: Sheet
 * writes are recorded instead of sent, database writes are recorded instead of executed, inside a read-only transaction.
 */
import type pg from "pg";
import { makeSheetSync, DETAILS, DETAILS_SPEC, J, JOBS, JOBS_SPEC, type SheetsApi } from "./sheet.js";

export interface SheetPreview {
  /** true when the Sheet would not be rewritten at all */
  sheetUnchanged: boolean;
  jobs: { added: string[]; removed: string[]; changed: { job: string; column: string; from: string; to: string }[]; reordered: boolean };
  detailsRewritten: boolean;
  /** database writes the sync would make, counted by kind ("sheet baseline" is bookkeeping the user never sees) */
  database: Record<string, number>;
}

const KINDS: [RegExp, string][] = [[/set sheet_status/i, "sheet baseline"], [/set status=/i, "status from the Sheet"], [/set notes=/i, "notes from the Sheet"], [/set dismissed_at/i, "jobs dismissed (closed or stale)"]];

export async function previewSheetSync(api: Pick<SheetsApi, "getValues">, pool: pg.Pool, userId: string): Promise<SheetPreview> {
  const written = new Map<string, string[][]>();
  const database: Record<string, number> = {};
  const client = await pool.connect();
  try {
    await client.query("begin transaction read only");                       // backstop: the database refuses any write that slips through
    const readOnly = { query: async (sql: string, params?: unknown[]) => {
      if (!/^\s*(update|insert|delete)\b/i.test(sql)) return client.query(sql, params);
      const kind = KINDS.find(([re]) => re.test(sql))?.[1] ?? "other";
      database[kind] = (database[kind] ?? 0) + 1;
      return { rows: [], rowCount: 1 };
    } } as unknown as pg.Pool;
    // Match cells link to the Details tab by its tab number: take it from the Sheet's own links, so they compare equal
    const recorder: SheetsApi = {
      getValues: (id, range) => api.getValues(id, range),
      ensureTab: async (id) => Number((await api.getValues(id, `${JOBS}!A2:S`)).map((r) => /#gid=(\d+)/.exec(r[J.match] ?? "")?.[1]).find(Boolean) ?? 0),
      replaceAll: async (_id, spec, rows) => { written.set(spec.title, rows); },
    };
    await makeSheetSync(recorder).sync(readOnly, userId);
    const sheetId = (await client.query<{ sheet_id: string | null }>("select sheet_id from users where id=$1", [userId])).rows[0]?.sheet_id;

    const jobs: SheetPreview["jobs"] = { added: [], removed: [], changed: [], reordered: false };
    const want = written.get(JOBS);
    if (want && sheetId) {
      const have = (await api.getValues(sheetId, `${JOBS}!A2:S`)).filter((r) => r[J.id]);
      const name = (r: string[]) => `${r[J.company] ?? ""} - ${r[J.role] ?? ""}`;
      const before = new Map(have.map((r) => [r[J.id]!, r])), after = new Set(want.map((r) => r[J.id]!));
      for (const r of want) {
        const old = before.get(r[J.id]!);
        if (!old) { jobs.added.push(name(r)); continue; }
        JOBS_SPEC.headers.forEach((column, i) => { if ((old[i] ?? "") !== String(r[i] ?? "")) jobs.changed.push({ job: name(r), column, from: old[i] ?? "", to: String(r[i] ?? "") }); });
      }
      jobs.removed = have.filter((r) => !after.has(r[J.id]!)).map(name);
      const kept = want.map((r) => r[J.id]!).filter((id) => before.has(id)), was = have.map((r) => r[J.id]!).filter((id) => after.has(id));
      jobs.reordered = kept.some((id, i) => id !== was[i]);
    }
    return { sheetUnchanged: !written.has(JOBS) && !written.has(DETAILS), jobs, detailsRewritten: written.has(DETAILS_SPEC.title), database };
  } finally {
    await client.query("rollback").catch(() => {});
    client.release();
  }
}
