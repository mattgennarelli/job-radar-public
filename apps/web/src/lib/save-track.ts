/** Status / notes for one grouped match, written with the user's session: RLS limits it to their rows and these two columns. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadGroups } from "./matches";
import { TrackInput } from "./track-input";

export type SaveResult = { ok: true } | { ok: false; error: string };

export async function saveTrack(db: SupabaseClient, raw: unknown): Promise<SaveResult> {
  const input = TrackInput.safeParse(raw);
  if (!input.success) return { ok: false, error: "Notes can be up to 5,000 characters." };
  const { postingId, status, notes, wasStatus, wasNotes } = input.data;
  const change: { status?: string; notes?: string | null } = {};
  if (status !== wasStatus) change.status = status;
  if (notes !== wasNotes) change.notes = notes || null;
  if (!Object.keys(change).length) return { ok: true };
  // the same job posted several times moves together, as it does in the Sheet
  const group = (await loadGroups(db, { includeClosed: true })).find((g) => g.ids.includes(postingId));
  if (!group) return { ok: false, error: "That job is no longer in your list." };
  const { data, error } = await db.from("matches").update(change).in("posting_id", group.ids).select("posting_id");
  if (error || !data?.length) return { ok: false, error: "Couldn't save. Try again." };
  return { ok: true };
}
