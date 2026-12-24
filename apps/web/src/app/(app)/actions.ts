"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { loadRequirements, type Requirement } from "@/lib/matches";
import { saveTrack } from "@/lib/save-track";
import { requireUser, userClient } from "@/lib/supabase";

export interface SaveState { saved?: boolean; error?: string }

export async function save(_prev: SaveState, form: FormData): Promise<SaveState> {
  const { db } = await requireUser();
  const result = await saveTrack(db, Object.fromEntries(["postingId", "status", "notes", "wasStatus", "wasNotes"].map((k) => [k, form.get(k)])));
  if (!result.ok) return { error: result.error };
  revalidatePath("/matches");
  revalidatePath("/tracker");
  return { saved: true };
}

/** Evidence for one job, read when its card is opened. Row-level security limits it to the signed-in user's match. */
export async function requirements(postingId: string): Promise<{ items?: Requirement[]; error?: string }> {
  const { db } = await requireUser();
  if (typeof postingId !== "string" || postingId.length > 500) return { error: "Couldn't load the requirements." };
  try { return { items: await loadRequirements(db, postingId) }; } catch { return { error: "Couldn't load the requirements. Close and open it to try again." }; }
}

export async function signOut() {
  const db = await userClient();
  await db.auth.signOut();
  redirect("/login");
}
