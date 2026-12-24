/** Validate and save the criteria form. The write itself only succeeds with this server's signature (migration 0024). */
import "server-only";
import { applyHardFilters, candidateYoe, cleanTitles, deriveCategorySearch, ParsedProfile, tagLimit, titlePattern, verifySignature, type CriteriaConfig, type PostingFacts, type TagCount, type TagLLM } from "@job-radar/core";
import type { SupabaseClient } from "@supabase/supabase-js";
import { applyForm, EMPTY_CONFIG, type Field } from "./criteria-form";
import { parseCriteria } from "./criteria";
import { loadGroups } from "./matches";
import { explain, signedRpc } from "./signed";

const UNAVAILABLE = "Our job matcher is temporarily unavailable. What you typed is still here; try again in a minute.";
/** The real reason goes to the server log only (no user text, no keys). */
const logFailure = (step: string, e: unknown) => {
  const x = e as { code?: string; status?: number; name?: string; message?: string };
  console.error(`criteria: ${step} failed: ${[x?.name, x?.status ?? x?.code, x?.message].filter(Boolean).join(" ").slice(0, 500)}`);
};

/** `previous`: the tags a hand-tagged category has now, which the user may keep instead of the new ones. */
export interface CategoryReview { name: string; description: string; tags: TagCount[]; titles: string[]; open: number | null; warning?: string; previous?: string[] }
export interface SaveCriteriaState { error?: string; field?: Field; saved?: boolean; confirm?: { open: number; perDay: number; added: string[] }; review?: CategoryReview[] }
/** What the user approved on the review step, sent back with the form. */
export interface ReviewedTags { name: string; description: string; tags: string[]; titles?: string[]; keep?: boolean }

export async function saveCriteria(db: SupabaseClient, userId: string, input: unknown, o: { version: number; confirmed: boolean; llm: TagLLM | null; reviewed?: ReviewedTags[] }): Promise<SaveCriteriaState> {
  const [stored, profile] = await Promise.all([db.from("criteria").select("config, version").maybeSingle(), db.from("profiles").select("version, resume_text, parsed_profile").maybeSingle()]);
  if (stored.error || profile.error) {
    logFailure("loading", stored.error ?? profile.error);
    return { error: "Couldn't load your criteria just now. What you typed is still here; try again in a minute." };
  }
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

  // categories that need search tags: new ones, and any whose description changed
  const before = new Map<string, any>((raw.categories as any[]).map((c) => [c.name, c]));
  const needTags = (config.categories as any[]).filter((c) => { const old = before.get(c.name); return !old || old.description !== c.description; });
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
    if (all.error) { logFailure("tag vocabulary", all.error); return { error: UNAVAILABLE }; }
    const vocab = all.data as TagCount[], max = tagLimit(process.env.TAG_MAX_OPEN_POSTINGS);
    const counts = new Map(vocab.map((v) => [v.tag, v.n]));
    const review: CategoryReview[] = [];
    // the user's own filters as matching will apply them: metro areas widened, years from their resume
    const resumeText = (profile.data?.resume_text as string | undefined) ?? "";
    const filters: Filters = { config, resumeText, years: profile.data ? candidateYoe(resumeText, ParsedProfile.parse(profile.data.parsed_profile ?? {})) : null };
    for (const c of needTags) {
      const approved = reviewed(c);
      // tags written by hand are only replaced when the user says so
      const old = before.get(c.name), hand = !!old && old.tags_source !== "derived";
      if (hand && approved?.keep) continue;
      let tags: string[] = approved?.tags.filter((t) => counts.has(t)) ?? [], titles = cleanTitles(approved?.titles, c);
      if (!approved) try { ({ tags, titles } = await deriveCategorySearch(o.llm!, vocab, c, max)); } catch (e) { logFailure("model call", e); return { error: UNAVAILABLE }; }
      if (!titles.length) tags = tags.filter((t) => counts.get(t)! <= max);       // a too-broad tag is never searched without a title
      // a hand-written title rule stays, so new tags can't bring a title rule of their own
      const ownRule = hand && !!old.title_include?.length;
      if (ownRule) { titles = []; tags = tags.filter((t) => counts.get(t)! <= max); }
      if (!tags.length && !titles.length && !hand) return { field: "categories", error: `"${c.name}" needs at least one specific search tag or job title. List the titles you want, like “financial analyst, budget analyst”, or describe the tasks and field.` };
      if (unreviewed.length) review.push({ name: c.name, description: c.description, tags: tags.map((t) => ({ tag: t, n: counts.get(t)! })), titles, ...(hand && { previous: old.function_tags as string[] }),
        ...(tags.length || titles.length ? await searchSize(db, tags, titles, counts, max, filters) : { open: null }) });
      if (!tags.length && !titles.length) continue;      // hand-tagged with nothing better to offer: only keeping is possible
      c.function_tags = tags;
      if (ownRule) continue;
      c.tags_source = "derived";
      if (titles.length) c.title_include = titles.map(titlePattern); else delete c.title_include;
    }
    // the user sees what will be searched for, with counts, before anything is saved
    if (unreviewed.length) return { review, ...(recheck && { confirm: await confirm() }) };
  }
  if (recheck && !o.confirmed) return { confirm: await confirm() };
  const result = await signedRpc(db, userId, "web_save_criteria", { version: o.version, config, recheck, prior_sig: priorSig });
  return result.ok ? { saved: true } : { error: result.error };
}

const num = (n: number) => n.toLocaleString("en-US");
interface Filters { config: unknown; resumeText: string; years: number | null }
/**
 * About how many open jobs this search finds that also pass the user's location, level and pay filters, and, when that is
 * over the limit, one concrete way to narrow it.
 */
async function searchSize(db: SupabaseClient, tags: string[], titles: string[], counts: Map<string, number>, max: number, f: Filters): Promise<{ open: number | null; warning?: string }> {
  const r = await db.rpc("web_search_rows", { p_tags: tags, p_titles: titles });
  if (r.error || !r.data) { logFailure("job count", r.error); return { open: null }; }
  const { total, rows } = r.data as { total: number; rows: { title: string; facts: PostingFacts }[] };
  const { hard } = parseCriteria(f.config);
  const passing = rows.filter((x) => applyHardFilters(hard, { title: x.title, company: "", facts: x.facts }, { candidateYoe: f.years, resumeText: f.resumeText }).pass);
  // a very wide search arrives as a sample: scale it up
  const count = (keep: (x: (typeof rows)[number]) => boolean) => (rows.length ? Math.round((passing.filter(keep).length * total) / rows.length) : 0);
  const open = count(() => true);
  if (open <= max) return { open };
  const lead = `That's a wide search: more than ${num(max)} jobs, so each day's list is picked from a small part of them.`;
  if (titles.length > 1) {
    // the title whose removal narrows it most
    const best = titles.map((t) => { const rest = titles.filter((x) => x !== t), rx = new RegExp(rest.map(titlePattern).join("|"), "i"); return { t, rest, n: count((x) => rx.test(x.title)) }; }).sort((a, b) => a.n - b.n)[0]!;
    if (best.n < open) return { open, warning: `${lead} To narrow it, untick “${best.t}”: that leaves about ${num(best.n)} (${best.rest.join(", ")}).` };
  }
  if (titles.length) return { open, warning: `${lead} To narrow it, use a more specific title, for example “payments ${titles[0]}” instead of “${titles[0]}”.` };
  const top = [...tags].sort((a, b) => counts.get(b)! - counts.get(a)!)[0]!;
  const others = tags.filter((t) => t !== top);
  const without = others.length ? `untick “${top.replaceAll("_", " ")}”: that leaves about ${num(count((x) => x.facts.function_tags.some((t) => others.includes(t))))}` : "describe the specific tasks or field you mean";
  return { open, warning: `${lead} To narrow it, ${without}.` };
}
