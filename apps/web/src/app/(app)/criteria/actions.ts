"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod/v4";
import { queueFirstMatches, setup } from "@/lib/account";
import { suggest, type Suggestion } from "@/lib/assist";
import { FormInput, type CriteriaForm } from "@/lib/criteria-form";
import { explain } from "@/lib/signed";
import { saveCriteria, type ReviewedTags, type SaveCriteriaState } from "@/lib/save-criteria";
import { webModel } from "@/lib/model";
import { requireUser } from "@/lib/supabase";

const ReviewedList = z.array(z.object({ name: z.string().max(60), description: z.string().max(1500), tags: z.array(z.string().max(80)).max(18), titles: z.array(z.string().max(60)).max(12).default([]), keep: z.boolean().default(false) })).max(12);

export async function save(_prev: SaveCriteriaState, form: FormData): Promise<SaveCriteriaState> {
  const { db, user } = await requireUser();
  let input: unknown;
  try { input = JSON.parse(String(form.get("form") ?? "")); } catch { return { error: "Couldn't read the form. Reload and try again." }; }
  let reviewed: ReviewedTags[] | undefined;
  try { const sent = form.get("tags"); if (sent) reviewed = ReviewedList.parse(JSON.parse(String(sent))); } catch { return { error: "Couldn't read the form. Reload and try again." }; }
  const result = await saveCriteria(db, user.id, input, { version: Number(form.get("version")), confirmed: form.get("confirmed") === "yes", llm: webModel(db, user.id, 600), reviewed });
  if (result.saved) { revalidatePath("/", "layout"); revalidatePath("/matches"); revalidatePath("/tracker"); }
  // the last step of onboarding: ask for first matches and show them arriving
  if (result.saved && Number(form.get("version")) === 0) {
    const has = await setup(db);
    if (has.profile) { await queueFirstMatches(db); redirect("/matches"); }
    redirect("/profile");
  }
  return result;
}

/** "Anything else?": proposes changes to the form as it stands on the page. Saves nothing. */
export async function assist(formJson: string, text: string): Promise<{ error: string } | Suggestion> {
  const { db, user } = await requireUser();
  const words = z.string().trim().min(3).max(600).safeParse(text);
  if (!words.success) return { error: "Say what you want in a sentence or two (up to 600 characters)." };
  let form;
  try { form = FormInput.parse(JSON.parse(formJson)) as CriteriaForm; } catch { return { error: "Fix the marked fields above first, then try again." }; }
  const llm = webModel(db, user.id, 700);
  if (!llm) return { error: "This needs the model, which isn't set up here. Use the settings below instead." };
  const quota = await db.rpc("web_take_assist");
  if (quota.error) return { error: explain(quota.error.message) };
  try {
    return (await suggest(llm, form, words.data)) ?? { error: "Couldn't turn that into settings. Try saying it more simply, or use the settings below." };
  } catch (e) {
    console.error(`criteria: assist failed: ${(e as Error).message.slice(0, 300)}`);
    return { error: "Our job matcher is temporarily unavailable. What you typed is still here; try again in a minute." };
  }
}
