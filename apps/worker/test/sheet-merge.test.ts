import { describe, expect, it } from "vitest";
import { mergeNotes, mergeStatus } from "../src/sheet-merge.js";

describe("sheet / dashboard merge", () => {
  it("status: only the side that changed since the last sync wins; dashboard wins a conflict", () => {
    expect(mergeStatus("new", "applied", "new")).toBe("applied");                 // dashboard edit, stale Sheet cell
    expect(mergeStatus("applied", "new", "new")).toBe("applied");                 // Sheet edit
    expect(mergeStatus("not_interested", "applied", "new")).toBe("applied");      // both
    expect(mergeStatus(undefined, "interested", "new")).toBe("interested");
  });
  it("notes: a stale blank cell never erases a dashboard note; a conflict keeps both", () => {
    expect(mergeNotes("", "called them", "")).toBe("called them");
    expect(mergeNotes("sheet note", "", "")).toBe("sheet note");
    expect(mergeNotes("", "", "old")).toBe("");                                   // cleared in the dashboard or Sheet
    expect(mergeNotes("", "old", "old")).toBe("");                                // cleared in the Sheet
    expect(mergeNotes("from sheet", "from web", "")).toBe("from web | from sheet");
  });
});
