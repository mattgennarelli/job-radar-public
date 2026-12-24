"use server";
import { isDeepStrictEqual } from "node:util";
import { RESUME_SYSTEM, verifySignature } from "@job-radar/core";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { queueFirstMatches, setup } from "@/lib/account";
import { loadContext, loadGroups } from "@/lib/matches";
import { webModel } from "@/lib/model";
import { Draft, MAX_FILE_BYTES, MAX_RESUME_CHARS, mergeDraft, toDraft } from "@/lib/profile-form";
import { resumeText } from "@/lib/resume-text";
import { explain, signedRpc } from "@/lib/signed";
import { requireUser } from "@/lib/supabase";

export interface ReadState { error?: string; notice?: string; draft?: Draft; resumeText?: string; path?: string }

/** Step 1: read an uploaded or pasted resume into a draft. Nothing about the profile is saved here. */
export async function readResume(_prev: ReadState, form: FormData): Promise<ReadState> {
  const { db, user } = await requireUser();
  const file = form.get("file");
  const pasted = String(form.get("pasted") ?? "").trim();
  let text = pasted, path: string | undefined, bytes: Uint8Array | null = null, name = "";
  if (file instanceof File && file.size) {
    if (file.size > MAX_FILE_BYTES) return { error: "That file is over 4 MB." };
    name = file.name.toLowerCase();
    bytes = new Uint8Array(await file.arrayBuffer());
    const read = await resumeText(name, bytes);
    if (read == null) return { error: "Couldn't read that file. Use a PDF, DOCX or TXT file, or paste the text." };
    text = read.trim();
  }
  if (text.length < 100) return { error: "That's too little text to be a resume. Upload a file or paste the whole thing." };
  text = text.slice(0, MAX_RESUME_CHARS);
  if (bytes) {
    path = `${user.id}/resume.${name.split(".").pop()}`;
    const up = await db.storage.from("resumes").upload(path, bytes, { upsert: true, contentType: (file as File).type || "application/octet-stream" });
    if (up.error) return { error: "Couldn't upload the file. Try again, or paste the text." };
  }
  const llm = webModel(db, user.id, 3000);
  const blank = { resumeText: text, path, draft: toDraft({}) };
  if (!llm) return { ...blank, notice: "Automatic reading isn't set up here, so add your roles below." };
  const quota = await db.rpc("web_take_parse");
  if (quota.error) return { error: explain(quota.error.message) };
  try {
    const out = await llm(RESUME_SYSTEM, text.slice(0, 20_000));
    return { resumeText: text, path, draft: toDraft(JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1))) };
  } catch {
    return { ...blank, notice: "Couldn't read it automatically. Add your roles below, or try again." };
  }
}

export interface SaveProfileState { error?: string; saved?: boolean; confirm?: { open: number; perDay: number } }

/** Step 2: the user confirms what they reviewed. A change that re-grades jobs asks once more, with what it will re-check. */
export async function saveProfile(_prev: SaveProfileState, form: FormData): Promise<SaveProfileState> {
  const { db, user } = await requireUser();
  let draft: Draft;
  try { draft = Draft.parse(JSON.parse(String(form.get("draft") ?? ""))); } catch { return { error: "One field is too long to save. Shorten it (names and titles 300 characters, summary 2,000) and try again." }; }
  const current = await db.from("profiles").select("resume_text, parsed_profile, version").maybeSingle();
  if (current.error) return { error: "Couldn't load your profile. Try again." };
  const posted = String(form.get("resumeText") ?? "").replace(/\r\n?/g, "\n").slice(0, MAX_RESUME_CHARS);
  const text = posted || current.data?.resume_text || "";
  if (!text) return { error: "Add your resume first." };
  const path = String(form.get("path") ?? "");
  const merged = mergeDraft(current.data?.parsed_profile, draft);
  // compared as the screen shows them, so fields the form adds with empty defaults don't count as an edit
  if (current.data && current.data.resume_text === text && isDeepStrictEqual(toDraft(current.data.parsed_profile), draft)) return { saved: true };
  const ctx = await loadContext(db);
  if (current.data && form.get("confirmed") !== "yes") {
    // the database decides what is cosmetic (name, contact, formatting) and what re-grades jobs
    const rechecks = await db.rpc("web_profile_rechecks", { p_resume: text, p_parsed: merged });
    if (rechecks.error) return { error: "Couldn't save. Try again." };
    if (rechecks.data) {
      const open = (await loadGroups(db)).filter((g) => !g.closed).length;
      return { confirm: { open, perDay: ctx.crit?.output.verify_cap ?? 100 } };
    }
  }
  const result = await signedRpc(db, user.id, "web_save_profile", {
    version: current.data?.version ?? 0, resume_text: text, parsed_profile: merged,
    resume_path: path.startsWith(`${user.id}/`) ? path : null,
    prior_sig: ctx.crit ? verifySignature(current.data?.version ?? 1, ctx.crit.categories) : "",
  });
  if (!result.ok) return { error: result.error };
  revalidatePath("/profile");
  revalidatePath("/matches");
  if (!current.data) {                                      // first resume: on to the next step of setup
    if (!(await setup(db)).criteria) redirect("/criteria");
    await queueFirstMatches(db);
    redirect("/matches");
  }
  return { saved: true };
}
