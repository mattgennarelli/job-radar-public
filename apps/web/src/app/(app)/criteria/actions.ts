"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod/v4";
import { queueFirstMatches, setup } from "@/lib/account";
import { saveCriteria, type ReviewedTags, type SaveCriteriaState } from "@/lib/save-criteria";
import { webModel } from "@/lib/model";
import { requireUser } from "@/lib/supabase";

const ReviewedList = z.array(z.object({ name: z.string().max(60), description: z.string().max(1500), tags: z.array(z.string().max(80)).max(18) })).max(12);

export async function save(_prev: SaveCriteriaState, form: FormData): Promise<SaveCriteriaState> {
  const { db, user } = await requireUser();
  let input: unknown;
  try { input = JSON.parse(String(form.get("form") ?? "")); } catch { return { error: "Couldn't read the form. Reload and try again." }; }
  let reviewed: ReviewedTags[] | undefined;
  try { const sent = form.get("tags"); if (sent) reviewed = ReviewedList.parse(JSON.parse(String(sent))); } catch { return { error: "Couldn't read the form. Reload and try again." }; }
  const result = await saveCriteria(db, user.id, input, { version: Number(form.get("version")), confirmed: form.get("confirmed") === "yes", llm: webModel(db, user.id, 600), reviewed });
  if (result.saved) { revalidatePath("/criteria"); revalidatePath("/matches"); revalidatePath("/tracker"); }
  // the last step of onboarding: ask for first matches and show them arriving
  if (result.saved && Number(form.get("version")) === 0) {
    const has = await setup(db);
    if (has.profile) { await queueFirstMatches(db); redirect("/matches"); }
    redirect("/profile");
  }
  return result;
}
