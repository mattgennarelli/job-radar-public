import { describe, expect, it } from "vitest";
import { groupRows, type IndexRow } from "@/lib/matches";
import { TrackInput } from "@/lib/track-input";

const row = (id: string, o: Partial<IndexRow> = {}): IndexRow => ({ posting_id: id, status: "new", notes: null, delivered_at: "2026-12-01T12:00:00Z", digest_position: 1, link_url: null, category: "Planning", company: "Contoso Foods", title: "Demand Planner", locations: [], ...o });

describe("grouping", () => {
  it("one entry per job posted twice: most advanced status, any note, represented by the link that was sent", () => {
    const [g, ...rest] = groupRows([row("a", { status: "interested", notes: "n" }), row("b", { status: "applied", link_url: "https://x.test/b" })]);
    expect(rest).toEqual([]);
    expect(g).toMatchObject({ id: "b", status: "applied", notes: "n" });
    expect(g!.ids.sort()).toEqual(["a", "b"]);
  });
  it("newest delivery first; older stored statuses read like the Sheet", () => {
    const g = groupRows([row("old", { title: "A", status: "interviewing", delivered_at: "2026-11-01T00:00:00Z" }), row("new", { title: "Inventory Analyst", company: "Fabrikam", })]);
    expect(g.map((x) => [x.id, x.status])).toEqual([["new", "new"], ["old", "applied"]]);
  });
});

describe("tracker input", () => {
  const ok = { postingId: "p", status: "applied", notes: " hi\r\nthere ", wasStatus: "new", wasNotes: "" };
  it("trims and normalises notes", () => expect(TrackInput.parse(ok).notes).toBe("hi\nthere"));
  it("rejects a status that isn't offered and over-long notes", () => {
    expect(TrackInput.safeParse({ ...ok, status: "interviewing" }).success).toBe(false);
    expect(TrackInput.safeParse({ ...ok, notes: "x".repeat(5001) }).success).toBe(false);
  });
});
