/**
 * Status / Notes can be edited in the Google Sheet and in the web dashboard. The database keeps what the Sheet held at the
 * last sync (matches.sheet_status / sheet_notes), so each sync can tell which side changed since then:
 * only the Sheet -> take the Sheet; only the dashboard -> keep the database; both -> dashboard status wins, both notes are kept.
 */
export function mergeStatus(sheet: string | undefined, db: string, base: string): string {
  if (!sheet || sheet === base) return db;       // blank / unknown cell, or the Sheet didn't change
  return db === base ? sheet : db;
}

export function mergeNotes(sheet: string, db: string, base: string): string {
  if (sheet === base || sheet === db) return db;
  if (db === base) return sheet;
  if (!sheet) return db;
  if (!db || sheet.includes(db)) return sheet;
  if (db.includes(sheet)) return db;
  return `${db} | ${sheet}`;
}
