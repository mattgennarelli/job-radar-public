/** Validate and save the criteria form. The write itself only succeeds with this server's signature (migration 0024). */
import "server-only";
import { deriveCategoryTags, specificTags, verifySignature, type CriteriaConfig, type TagCount, type TagLLM } from "@job-radar/core";
import type { SupabaseClient } from "@supabase/supabase-js";
import { applyForm, EMPTY_CONFIG, type Field } from "./criteria-form";
import { loadGroups } from "./matches";
import { explain, signedRpc } from "./signed";

export interface CategoryReview { name: string; description: string; tags: TagCount[] }
export interface SaveCriteriaState { error?: string; field?: Field; saved?: boolean; confirm?: { open: number; perDay: number; added: string[] }; review?: CategoryReview[] }
/** What the user approved on the review step, sent back with the form. */
export interface ReviewedTags { name: string; description: string; tags: string[] }

export async function saveCriteria(db: SupabaseClient, userId: string, input: unknown, o: { version: number; confirmed: boolean; llm: TagLLM | null; reviewed?: ReviewedTags[] }): Promise<SaveCriteriaState> {
  const [stored, profile] = await Promise.all([db.from("criteria").select("config, version").maybeSingle(), db.from("profiles").select("version").maybeSingle()]);
  if (stored.error || profile.error) return { error: "Couldn't load your criteria. Try again." };
  if ((stored.data?.version ?? 0) !== o.version) return { error: explain("stale_version") };
  const raw = (stored.data?.config ?? EMPTY_CONFIG) as Record<string, any>;
  const applied = applyForm(raw, input);
  if (!applied.ok) return { error: applied.error, field: applied.field };
  const config = applied.config as typeof applied.config & { output?: { timezone?: string; verify_cap?: number } };
  if (!stored.data) {                                       // the digest goes out on the new user's own clock
    const me = await db.from("users").select("timezone").maybeSingle();
    if (me.data?.timezone) config.output = { ...config.output, timezone: me.data.timezone as string };
  }
  if (stored.data && JSON.stringify(config) === JSON.stringify(raw)) return { saved: true };

  const pv = profile.data?.version ?? 1;
  // a stored category without `enabled` is enabled: the signature must be computed the way the pipeline computes it
  const enabled = (cats: any[]) => cats.map((c) => ({ ...c, enabled: c.enabled !== false })) as CriteriaConfig["categories"];
  const priorSig = stored.data ? verifySignature(pv, enabled(raw.categories)) : "";
  const recheck = !!stored.data && priorSig !== verifySignature(pv, enabled(config.categories));

  // categories that need search tags: new ones, and tool-made tags whose description changed
  const before = new Map<string, any>((raw.categories as any[]).map((c) => [c.name, c]));
  const needTags = (config.categories as any[]).filter((c) => { const old = before.get(c.name); return !old || (old.tags_source === "derived" && old.description !== c.description); });
  const reviewed = (c: { name: string; description: string }) => o.reviewed?.find((r) => r.name === c.name && r.description === c.description);
  const unreviewed = needTags.filter((c) => !reviewed(c));
  if (unreviewed.length && !o.llm) return { error: "Adding or rewording this category needs the model, which isn't set up here." };

  const confirm = async () => ({ open: (await loadGroups(db)).filter((g) => !g.closed).length, perDay: config.output?.verify_cap ?? 100, added: needTags.filter((c) => !before.has(c.name)).map((c) => c.name) });
  if (recheck) {
    const left = await db.rpc("web_quota_left");
    if ((left.data as { kind: string; remaining: number }[] | null)?.find((q) => q.kind === "edit")?.remaining === 0) return { error: explain("quota_exceeded") };      // before paying for tags
  }
  if (needTags.length) {
    const all = await db.rpc("web_tag_vocabulary");
    if (all.error) return { error: "Couldn't set up the category. Try again." };
    const vocab = specificTags(all.data as TagCount[], process.env.TAG_MAX_OPEN_POSTINGS);       // too-broad tags never reach the model or the config
    const counts = new Map(vocab.map((v) => [v.tag, v.n]));
    const review: CategoryReview[] = [];
    for (const c of needTags) {
      let tags: string[] = reviewed(c)?.tags.filter((t) => counts.has(t)) ?? [];
      if (!reviewed(c)) try { tags = await deriveCategoryTags(o.llm!, vocab, c); } catch { /* reported below */ }
      if (!tags.length) return { field: "categories", error: `"${c.name}" needs at least one specific search tag. Describe the work in more detail: the tasks, tools or field.` };
      c.function_tags = tags;
      c.tags_source = "derived";
      review.push({ name: c.name, description: c.description, tags: tags.map((t) => ({ tag: t, n: counts.get(t)! })) });
    }
    // the user sees what will be searched for, with counts, before anything is saved
    if (unreviewed.length) return { review, ...(recheck && { confirm: await confirm() }) };
  }
  if (recheck && !o.confirmed) return { confirm: await confirm() };
  const result = await signedRpc(db, userId, "web_save_criteria", { version: o.version, config, recheck, prior_sig: priorSig });
  return result.ok ? { saved: true } : { error: result.error };
}
