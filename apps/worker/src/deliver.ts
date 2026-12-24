import { parseCriteria } from "./metros.js";
import {
  linkLocation, isGeneralApplication, AGENCY_TEXT_SQL, AI_WORK_SQL, AI_GIG_SQL, countedOffice, languageGate, applyHardFilters, candidateYoe, categoryTitleOk, roleTextOf, enabledCategories, isNonUsPosting, isStale, requiredYoe, ParsedProfile, requiredShare, rankScore, assertUrlsFromPostings, displayCompany, postedText, postedInfo, deadlineText, collapseTitle, CriteriaConfig, finalScore, firstSentence, multipliers, verifySignature, groupSimilar, isDue, officeText, payShort, pickRepresentative, preferredGeos, renderDigest, selectDigest, summarizeRequirements, sameJob, originalPosted, geoMatches, inCompanyGroup,
  type CategoryFit, type LevelFit, type CheckedReq, type DigestItem, type EligibleMatch, type Location, type PostingFacts,
} from "@job-radar/core";
import type pg from "pg";
import { setEgressStage, slimFacts } from "./db.js";
import { STALE_EXCLUDE_DAYS } from "./stale.js";
import { verifyWorkdayLink } from "./linkcheck.js";
import { unsubUrl, type Alerter, type Mailer } from "./mailer.js";
import { alertOnce } from "./ledger.js";
import type { SheetSync } from "./sheet.js";

export interface DeliverDeps {
  mailer: Mailer; alert: Alerter; now: Date;
  from: string; /** https endpoint that pauses the user; when absent a mailto: unsubscribe is used */ unsubBase?: string | null; unsubSecret?: string; /** mailbox for the mailto: fallback */ unsubMailto?: string; contactName?: string;
  sheet?: SheetSync | null;
  /** TEMPORARY test override, keyed by the user's email: the digest goes to this address instead (logged; nothing else about the user changes) */
  redirect?: Record<string, string>;
  /** only these user emails (testing) */
  only?: string[];
  /** preview only: parsed_profile data to use instead of the stored one, keyed by email */
  parsedProfileOverride?: Record<string, unknown>;
  /** dry-run preview: ignore paused status and the delivery clock (the caller runs this inside a rolled-back transaction) */
  preview?: boolean;
  /** activation: send now even before deliver_at (still at most one digest per local day) */
  ignoreClock?: boolean;
  /** with ignoreClock: a new user's first digest, asked for just now, goes out even in quiet hours */
  ignoreQuiet?: boolean;
  /** resolve an aggregator (Adzuna) redirect to the employer's own posting URL; null when it can't be resolved */
  resolveUrl?: (url: string) => Promise<string | null>;
  /** live check of a rewritten Workday link (200 + same requisition ID); a failing link falls back to the feed URL */
  checkLink?: (url: string) => Promise<boolean>;
  /** receives every verified, non-'other' match with the stage it stopped at (or 'picked' + position); no effect on delivery */
  onTrace?: (rows: TraceRow[]) => void;
}
/** One verified match and what happened to it on the way to the digest (preview / tracing only). */
export interface TraceRow { /** required (non-soft) requirements by status: met / partly / not met / unclear */ req?: { met: number; partial: number; notMet: number; unclear: number; total: number }; id: string; company: string; title: string; category: string; fit: number; level: string; location: string; posted: string; tier: string | null; outcome: string; detail?: string; pos?: number; nonUs: boolean; /** years the posting needs: stated, else implied by level/title */ needYoe: number | null; /** unmet / partial / unclear required items */ missing?: string[]; /** stage-1: final score and its parts */ score?: number; parts?: object; category_fit?: string; level_fit?: string }
const reqCounts = (reqs: { type: string; kind?: string; status: string }[]) => {
  const q = reqs.filter((x) => x.type === "required" && x.kind !== "soft");
  const n = (st: string) => q.filter((x) => x.status === st).length;
  return { met: n("met"), partial: n("partial"), notMet: n("not_met"), unclear: n("unclear"), total: q.length };
};
export type DeliverOutcome = "sent" | "skipped_empty" | "not_due" | "already_done" | "paused" | "failed" | "no_unsubscribe";
/** the mailbox behind an address, ignoring a +tag */
const baseMailbox = (e: string) => e.trim().toLowerCase().replace(/\+[^@]*@/, "@");
export interface DeliverResult { email: string; outcome: DeliverOutcome; newCount?: number; stillOpenCount?: number; error?: string }

interface Row {
  id: string; url: string; company: string; title: string; location: string | null; agency_text: boolean; ai_gig: boolean; description: string | null;
  facts: PostingFacts; vr: { category: string; category_fit?: CategoryFit; level_fit?: LevelFit; fit: number; role_summary: string; why_fit: string; requirements: CheckedReq[]; flags?: string[] }; filter_pass: boolean;
  posted: string | null; last_seen: Date; via_aggregator?: boolean; feed_meta?: Record<string, unknown>; linkUrl?: string; shown?: string; score: number; times_shown: number; last_shown_at: Date | null; delivered_at: Date | null; test_only?: boolean; stale?: boolean; recheck?: boolean;
}

/** Deliver today's digest to every user who is due. A failure for one user never blocks the others. */
export async function deliverDue(pool: pg.Pool, deps: DeliverDeps): Promise<DeliverResult[]> {
  setEgressStage("deliver");
  const users = (await pool.query<{ id: string; email: string }>(
    // an account that hasn't finished onboarding (no profile or criteria yet) is skipped, not an error
    "select u.id, u.email from users u where u.status in ('active','paused') and exists (select 1 from profiles p where p.user_id=u.id) and exists (select 1 from criteria c where c.user_id=u.id) order by u.email")).rows
    .filter((u) => !deps.only?.length || deps.only.includes(u.email));
  const out: DeliverResult[] = [];
  for (const u of users) {
    try { out.push(await deliverUser(pool, u.id, deps)); }
    catch (e) {
      const msg = (e as Error).message;
      out.push({ email: u.email, outcome: "failed", error: msg });
      await deps.alert(`deliver failed for ${u.email}`, msg);
    }
  }
  return out;
}

export async function deliverUser(pool: pg.Pool, userId: string, deps: DeliverDeps): Promise<DeliverResult> {
  const u = (await pool.query<{ email: string; status: string; trusted: boolean; sheet_id: string | null; config: unknown; cv: number; pv: number; resume_text: string; parsed_profile: unknown; prior_sigs: string[] }>(
    `select u.email, u.status, u.trusted_recipient trusted, u.sheet_id, c.config, c.version cv, p.version pv, p.resume_text, p.parsed_profile, c.prior_sigs from users u join criteria c on c.user_id=u.id join profiles p on p.user_id=u.id where u.id=$1`, [userId])).rows[0];
  if (!u) throw new Error(`user ${userId} has no criteria/profile`);
  if (u.status !== "active" && !deps.preview) return { email: u.email, outcome: "paused" };
  // a real send to anyone but a trusted recipient / the operator needs the https one-click unsubscribe (signed link + List-Unsubscribe-Post); a mailto to the operator is not an unsubscribe for someone else
  if (!u.trusted && !deps.preview && !(deps.unsubBase && deps.unsubSecret) && baseMailbox(u.email) !== baseMailbox(deps.unsubMailto ?? "")) {
    await alertOnce(pool, deps.alert, "no-unsubscribe-endpoint", "Digest not sent: no unsubscribe endpoint", "UNSUBSCRIBE_BASE_URL / UNSUBSCRIBE_SECRET are not set, so digests to anyone other than the operator are held. Deploy the unsubscribe function and set them.");
    return { email: u.email, outcome: "no_unsubscribe" };
  }
  const crit = parseCriteria(u.config);
  const candYoe = candidateYoe(u.resume_text, ParsedProfile.parse(deps.parsedProfileOverride?.[u.email] ?? u.parsed_profile));

  const done = new Set((await pool.query<{ d: string }>("select local_date::text d from digests where user_id=$1 and status in ('sent','skipped','sending') order by local_date desc limit 14", [userId])).rows.map((r) => r.d));
  const due = isDue(deps.now, { deliver_at: crit.output.deliver_at, timezone: crit.output.timezone }, done);
  if (!due.due && !deps.preview && !(deps.ignoreClock && (deps.ignoreQuiet || !due.quiet) && !done.has(due.localDate))) return { email: u.email, outcome: done.has(due.localDate) ? "already_done" : "not_due" };

  // claim today's digest (unique per user + local date): a retry or a second runner can't double-send
  const claim = await pool.query("insert into digests (user_id, local_date, status) values ($1,$2,'sending') on conflict (user_id, local_date) do update set status='sending', error=null where digests.status='failed' returning id", [userId, due.localDate]);
  if (!claim.rowCount) return { email: u.email, outcome: "already_done" };
  const digestId = (claim.rows[0] as { id: number }).id;

  let sentId: string | null = null;
  try {
    // Valid verifications = same profile + same enabled categories. Rank weights and hard filters are applied HERE, in code,
    // so editing them never needs a re-verify: recompute each match's score and filter_pass from the stored fit and facts.
    const sig = verifySignature(u.pv, crit.categories);
    const all = (await pool.query<Row>(
      `select m.posting_id id, p.url, p.company, p.title, p.location, coalesce(p.description ~* $6, false) agency_text, coalesce(p.description ~* $7 and p.description ~* $8, false) ai_gig, case when coalesce(jsonb_array_length(m.verify_result->'requirements'), 0) = 0 then left(p.description, 900) end description, p.posted, p.last_seen, p.via_aggregator, p.feed_meta, ${slimFacts("e")} facts, (m.verify_result - 'why_fit' || jsonb_build_object('requirements', coalesce((select jsonb_agg(r - 'lines' - 'note' - 'cited' order by i) from jsonb_array_elements(m.verify_result->'requirements') with ordinality t(r, i)), '[]'::jsonb))) vr, m.score::float score, m.filter_pass, m.times_shown, m.last_shown_at, m.delivered_at, (dg.redirected_to is not null) test_only, not (m.profile_version=$2 and (m.verify_sig=$3 or (m.verify_sig is null and m.criteria_version=$4))) recheck, (coalesce(src.last_ok_at, src.created_at) < $5::timestamptz - make_interval(days => ${STALE_EXCLUDE_DAYS}) or coalesce(src.disabled_reason like 'blocked%', false)) stale
         from matches m left join digests dg on dg.id=m.digest_id join postings p on p.id=m.posting_id join sources src on src.id=p.source_id join posting_extracts e on e.posting_id=m.posting_id
        where m.user_id=$1 and m.status in ('new','interested') and m.dismissed_at is null and p.closed_at is null and m.verify_result is not null
          and m.verify_result->>'category' <> 'other'
          and ((m.profile_version=$2 and (m.verify_sig=$3 or (m.verify_sig is null and m.criteria_version=$4))) or m.verify_sig = any($9))`, [userId, u.pv, sig, u.cv, deps.now, AGENCY_TEXT_SQL, AI_WORK_SQL, AI_GIG_SQL, u.prior_sigs])).rows;
    // a match whose last digest went to a redirected (test) address was never really emailed to this user: it counts as undelivered here
    for (const r of all) if (r.test_only) { r.delivered_at = null; r.last_shown_at = null; r.times_shown = 0; }
    for (const r of all) r.vr.requirements = languageGate(r.vr.requirements, u.resume_text);
    // reposts: a posting whose twin (same company, title, location) was already delivered is that same job. It is never "New" again,
    // keeps the original posted date, and stays out entirely once the user acted on or dismissed the twin. Closed twins count.
    const history = (await pool.query<{ id: string; company: string; title: string; location: string | null; posted: string | null; last_seen: Date; status: string; dismissed: boolean; delivered_at: Date; last_shown_at: Date | null; times_shown: number }>(
      `select p.id, p.company, p.title, p.location, p.posted, p.last_seen, m.status, m.dismissed_at is not null dismissed, m.delivered_at, m.last_shown_at, m.times_shown
         from matches m join postings p on p.id=m.posting_id left join digests dg on dg.id=m.digest_id
        where m.user_id=$1 and m.delivered_at is not null and dg.redirected_to is null order by m.delivered_at`, [userId])).rows;
    const actioned: Row[] = [];
    for (let i = all.length - 1; i >= 0; i--) {
      const r = all[i]!;
      const twins = history.filter((h) => h.id !== r.id && sameJob(h, r));
      if (!twins.length) continue;
      if (twins.some((h) => h.dismissed || (h.status !== "new" && h.status !== "interested"))) { actioned.push(...all.splice(i, 1)); continue; }
      r.delivered_at = r.delivered_at ?? twins[0]!.delivered_at;
      r.times_shown = Math.max(r.times_shown, ...twins.map((h) => h.times_shown));
      r.last_shown_at = [r.last_shown_at, ...twins.map((h) => h.last_shown_at)].filter((t): t is Date => !!t).sort((a, b) => +b - +a)[0] ?? null;
      r.posted = originalPosted([...twins, r]);
    }
    // code-side category rules (title must / must not match): a verify result the title contradicts is out (e.g. plain software-engineer titles are not AI Product)
    const enabledNames = new Set(enabledCategories(crit).map((c) => c.name));     // a match whose category is not (or no longer) one of the user's current categories is never delivered
    const blocked: Row[] = [];
    // a source we haven't been able to read for a week: its jobs may be gone, so they are neither New nor Still open until it refreshes
    const unverified: Row[] = [];
    for (let i = all.length - 1; i >= 0; i--) if (all[i]!.stale) unverified.push(...all.splice(i, 1));
    for (let i = all.length - 1; i >= 0; i--) { const r = all[i]!; if (r.recheck) continue; if (!enabledNames.has(r.vr.category) || !categoryTitleOk(crit.categories.find((c) => c.name === r.vr.category), r.title, r.company, roleTextOf(r.vr))) blocked.push(...all.splice(i, 1)); }
    const changed: { id: string; score: number | null; pass: boolean }[] = [];
    const trace = new Map<string, TraceRow>();
    const tierOf = (r: Row) => (crit.rank.tiering ? rankScore(crit, { fit: r.vr.fit, category_fit: r.vr.category_fit, level_fit: r.vr.level_fit, company: r.company, category: r.vr.category, facts: r.facts, reqs: r.vr.requirements, posted: r.posted, anchor: r.last_seen, now: deps.now, title: r.title, candidateYoe: candYoe, location: r.location }).tier : null);
    const note = (r: Row, outcome: string, detail?: string) => { if (deps.onTrace) trace.set(r.id, { id: r.id, company: displayCompany(r.company), title: r.title, category: r.vr.category, fit: r.vr.fit, category_fit: r.vr.category_fit, level_fit: r.vr.level_fit, level: r.facts.seniority, location: r.shown ?? officeText(r.facts.locations, preferredGeos(crit), r.facts.workplace), posted: postedText(postedInfo(r.posted, r.last_seen)), tier: tierOf(r), outcome, detail, nonUs: isNonUsPosting(r.facts, `${r.location ?? ""} ${r.title}`), needYoe: requiredYoe(r.facts, r.title)?.yoe ?? null, score: r.score, parts: crit.rank.scoring ? rankScore(crit, { fit: r.vr.fit, category_fit: r.vr.category_fit, level_fit: r.vr.level_fit, company: r.company, category: r.vr.category, facts: r.facts, reqs: r.vr.requirements, posted: r.posted, anchor: r.last_seen, now: deps.now, title: r.title, candidateYoe: candYoe, location: r.location }).parts : undefined, req: reqCounts(r.vr.requirements), missing: r.vr.requirements.filter((x) => x.type === "required" && x.kind !== "soft" && (x.status === "not_met" || x.status === "partial" || x.status === "unclear")).map((x) => `${x.status === "not_met" ? "❌" : x.status === "partial" ? "🟡" : "❓"} ${x.text}`) }); };
    for (const r of unverified) note(r, "stale_source", `source not refreshed in ${STALE_EXCLUDE_DAYS}+ days`);
    for (const r of actioned) note(r, "already_actioned", "a repost of a job you already marked or dismissed");
    for (const r of blocked) note(r, "not_in_category", enabledNames.has(r.vr.category) ? `title doesn't fit ${r.vr.category}` : `${r.vr.category} is not one of your current categories`);
    const rows = all.filter((r) => {
      const floor = crit.output.min_required_match, share = requiredShare(r.vr.requirements);
      const hf = applyHardFilters(crit.hard, { title: r.title, company: r.company, facts: r.facts, agencyText: r.agency_text, aiGig: r.ai_gig }, { candidateYoe: candYoe, now: deps.now, resumeText: u.resume_text });
      const lowShare = !r.recheck && !crit.rank.scoring && floor > 0 && share != null && share < floor;
      const age = postedInfo(r.posted, r.last_seen).ageDays, tooOld = isStale(age, r.facts.deadline, deps.now, crit.rank.max_age_days ?? 180);
      if (tooOld) { note(r, "too_old", `${age}d old > max_age_days ${crit.rank.max_age_days ?? 180}`); return false; }
      if (!hf.pass) note(r, "hard_filter", hf.reason); else if (lowShare) note(r, "required_share", `${Math.round(share! * 100)}% of required met < ${Math.round(floor * 100)}%`);
      const v2 = !!crit.rank.scoring && !r.recheck;      // an old grade is about the old profile / categories: don't cut on it
      const rk2 = v2 ? rankScore(crit, { fit: r.vr.fit, category_fit: r.vr.category_fit, level_fit: r.vr.level_fit, company: r.company, category: r.vr.category, facts: r.facts, reqs: r.vr.requirements, posted: r.posted, anchor: r.last_seen, now: deps.now, title: r.title, candidateYoe: candYoe, location: r.location }) : null;
      if (v2 && hf.pass && rk2 && !rk2.eligible) note(r, `ineligible_${rk2.reason}`, rk2.detail);
      const pass = hf.pass && !lowShare && (!v2 || !!rk2?.eligible);
      const score = rankScore(crit, { fit: r.vr.fit, category_fit: r.vr.category_fit, level_fit: r.vr.level_fit, company: r.company, category: r.vr.category, facts: r.facts, reqs: r.vr.requirements, posted: r.posted, anchor: r.last_seen, now: deps.now, title: r.title, candidateYoe: candYoe, location: r.location }).score;
      if (pass !== r.filter_pass || score !== r.score) changed.push({ id: r.id, score, pass });
      r.score = score;
      return pass;
    });
    // the location a user is sent to is the apply link's own: the posting listing their preferred place (Workday: that office's link);
    // a local-only user never gets a job with no posting in their place
    const localOnly = crit.hard.location_mode === "local_only";
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i]!;
      const l = linkLocation({ url: r.url, location: r.location, facts: r.facts }, preferredGeos(crit), localOnly);
      if (!l) { note(r, "no_local_posting", "no posting in your place"); rows.splice(i, 1); continue; }
      r.linkUrl = l.url; r.shown = l.shown;
    }
    if (changed.length)
      await pool.query("update matches m set score = c.score, filter_pass = c.pass from (select unnest($2::text[]) id, unnest($3::numeric[]) score, unnest($4::boolean[]) pass) c where m.user_id = $1 and m.posting_id = c.id",
        [userId, changed.map((c) => c.id), changed.map((c) => c.score), changed.map((c) => c.pass)]);

    // same company + near-identical title (or same category and a near-identical summary) -> one entry (best score). Office variants merge their locations silently;
    // genuinely different near-duplicates ("TAS" vs "TAS (Health Care)") show as "+N similar role(s)".
    const places = new Set<string>();
    for (const r of rows) for (const l of r.facts.locations) for (const v of [l.city, l.state, l.country]) for (const w of (v ?? "").toLowerCase().split(/[\s,]+/)) if (w) places.add(w);
    const reps = groupSimilar(rows.map((r) => ({ ...r, category: r.vr.category, summary: firstSentence(r.vr.role_summary) })), places, { summaryThreshold: crit.output.similar_summary_threshold }).map((g) => {
      const best = pickRepresentative(g, preferredGeos(crit), crit.rank.preferred_country);
      const bestKey = collapseTitle(best.title, places).toLowerCase();
      const others = g.filter((x) => x !== best);
      const similar = others.filter((x) => collapseTitle(x.title, places).toLowerCase() !== bestKey).map((x) => ({ title: x.title, url: x.url }));
      const locations: Location[] = g.flatMap((x) => x.facts.locations);
      return { best, members: g, similar, locations };
    });
    const byId = new Map(reps.map((r) => [r.best.id, r]));
    for (const g of reps) for (const m of g.members) if (m !== g.best) note(m, "collapsed", `merged into ${displayCompany(g.best.company)} — ${g.best.title}`);
    const eligible: EligibleMatch[] = reps.map(({ best, members }) => ({
      id: best.id, category: best.vr.category, company: displayCompany(best.company), place: crit.output.location_shares.find((s) => best.facts.locations.some((l) => s.locations.some((g) => geoMatches(l, g))))?.name, nonUs: isNonUsPosting(best.facts, `${best.location ?? ""} ${best.title}`), score: best.score, fit: crit.rank.tiering && !crit.rank.scoring ? best.vr.fit : undefined, preRanked: !!crit.rank.tiering || !!crit.rank.scoring,
      delivered: members.some((m) => m.delivered_at != null), timesShown: Math.max(...members.map((m) => m.times_shown)),
      lastShownAt: members.map((m) => m.last_shown_at).filter((d): d is Date => !!d).sort((a, b) => +b - +a)[0] ?? null,
    }));

    const sel = selectDigest(eligible, crit, { stillOpenMaxShows: crit.output.still_open_max_shows, noFloor: !!crit.rank.scoring });
    if (deps.onTrace) {
      const pickedIds = new Map(sel.items.map((it, i) => [it.id, i + 1]));
      const perCo = crit.output.max_per_company ?? 2;
      const coPicked = new Map<string, number>();
      for (const it of sel.items) { const c = displayCompany(byId.get(it.id)!.best.company).toLowerCase(); coPicked.set(c, (coPicked.get(c) ?? 0) + 1); }
      for (const { best } of reps) {
        const pos = pickedIds.get(best.id);
        if (pos) { note(best, "picked", undefined); trace.get(best.id)!.pos = pos; continue; }
        const floor = crit.rank.scoring ? 0 : crit.output.min_score ?? 0;
        const e = eligible.find((x) => x.id === best.id)!;
        if ((e.fit ?? e.score) < floor) note(best, "below_min_score", `${e.fit != null ? "fit" : "score"} ${Math.round(e.fit ?? e.score)} < min_score ${floor}`);
        else if (e.nonUs && crit.output.max_non_us_per_digest != null && !e.delivered && sel.items.some((it) => eligible.find((x) => x.id === it.id)?.nonUs) && [...sel.items].filter((it) => eligible.find((x) => x.id === it.id)?.nonUs).length >= crit.output.max_non_us_per_digest) note(best, "non_us_cap", `digest already has ${crit.output.max_non_us_per_digest} non-US`);
        else if (crit.output.company_group_caps.some((g) => inCompanyGroup(displayCompany(best.company), g.companies) && sel.items.filter((it) => inCompanyGroup(displayCompany(byId.get(it.id)!.best.company), g.companies)).length >= g.max)) note(best, "company_group_cap");
        else if ((coPicked.get(displayCompany(best.company).toLowerCase()) ?? 0) >= perCo) note(best, "company_cap", `already ${perCo} from ${displayCompany(best.company)}`);
        else note(best, "not_picked", e.delivered ? "already delivered earlier" : "outranked: daily_max / category mix");
      }
      deps.onTrace([...trace.values()]);
    }
    const items: DigestItem[] = sel.items.map(({ id, label }) => {
      const { best, similar, locations } = byId.get(id)!;
      const reqs = best.vr.requirements;
      const place = eligible.find((e) => e.id === id)!.place;
      best.shown = countedOffice(best.shown ?? officeText(best.facts.locations, preferredGeos(crit), best.facts.workplace), best.facts.locations, crit.output.location_shares, place);
      return {
        postingId: best.id, url: best.linkUrl ?? best.url, company: displayCompany(best.company), title: best.title,
        office: best.shown, pay: payShort(best.facts),
        posted: postedText(postedInfo(best.posted, best.last_seen)), deadline: deadlineText(best.facts.deadline),
        summary: firstSentence(best.vr.role_summary), required: summarizeRequirements(reqs, 4, { facts: best.facts, candidateYoe: candYoe }), label, similar,
        general: isGeneralApplication(best.title) || undefined, recheck: best.recheck || undefined,
        limited: reqs.length ? null : ((best.description ?? "").length < 900 ? "snippet" : "none_listed"),
      };
    });
    // a rewritten Workday link only goes out if it passes a live check; otherwise the original feed URL (and that URL's own location)
    const check = deps.checkLink ?? ((u: string) => verifyWorkdayLink(u));
    for (const it of items) {
      const best = byId.get(it.postingId)!.best;
      if (!best.linkUrl || best.linkUrl === best.url) continue;
      if (await check(best.linkUrl).catch(() => false)) continue;
      it.url = best.url;
      it.office = linkLocation({ url: best.url, location: best.location, facts: best.facts }, [], false)?.shown ?? it.office;
      best.linkUrl = best.url;
    }
    // aggregator copies: use the employer's own URL (resolved from the aggregator redirect); if that can't be resolved, say so on the link
    const resolve = deps.resolveUrl ?? resolveEmployerUrl;
    for (const it of items) {
      const best = byId.get(it.postingId)!.best;
      if (!best.via_aggregator) continue;
      const cached = typeof best.feed_meta?.resolved_url === "string" ? best.feed_meta.resolved_url : null;
      const r = cached ?? (await resolve(best.url).catch(() => null));
      if (r) { it.url = r; if (!cached) await pool.query("update postings set feed_meta = feed_meta || $2::jsonb where id=$1", [best.id, JSON.stringify({ resolved_url: r })]); }
      else it.via = "Adzuna";
    }
    const allowed = new Set((await pool.query<{ url: string }>("select url from postings where id = any($1)", [reps.flatMap((r) => r.members.map((m) => m.id))])).rows.map((r) => r.url));
    for (const r of reps) { if (r.best.linkUrl) allowed.add(r.best.linkUrl); const c = r.best.feed_meta?.resolved_url; if (typeof c === "string") allowed.add(c); }
    for (const it of items) { const b = byId.get(it.postingId)!.best; if (b.via_aggregator && !it.via) allowed.add(it.url); }
    assertUrlsFromPostings(items, allowed);                       // links come from postings.url only

    const lastSent = (await pool.query<{ t: Date }>("select max(sent_at) t from digests where user_id=$1 and status='sent'", [userId])).rows[0]?.t ?? null;
    const closedSince = lastSent ? (await pool.query<{ n: number }>("select count(*)::int n from matches m join postings p on p.id=m.posting_id where m.user_id=$1 and m.last_shown_at is not null and m.status='new' and p.closed_at > $2", [userId, lastSent])).rows[0]!.n : 0;
    // the day's matching ran but couldn't verify anything it wanted to (API/credit failure, or the daily cap): say so instead of passing old matches off as today's search
    const lastRun = (await pool.query<{ degraded: boolean | null }>("select (stats->>'degraded')::boolean degraded from runs where stage='match' and user_id=$1 and finished_at > now() - interval '30 hours' order by id desc limit 1", [userId])).rows[0];
    const notice = lastRun?.degraded ? "Couldn't check new jobs today — showing earlier matches." : undefined;
    const unsubscribe = u.trusted ? null : deps.unsubBase && deps.unsubSecret ? unsubUrl(deps.unsubBase, deps.unsubSecret, userId) : `mailto:${deps.unsubMailto ?? "unsubscribe@localhost"}?subject=${encodeURIComponent("Unsubscribe")}`;
    const msg = renderDigest({ userEmail: u.email, sheetUrl: u.sheet_id ? `https://docs.google.com/spreadsheets/d/${u.sheet_id}/edit` : undefined, privacyUrl: !u.trusted && deps.unsubBase ? deps.unsubBase.replace(/\/unsubscribe\/?$/, "/privacy") : undefined, dateLabel: new Date(`${due.localDate}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }), items, summary: null, firstDigest: sel.firstDigest, unsubscribeUrl: unsubscribe ?? undefined, closedSince, notice, contactName: deps.contactName });
    if (deps.redirect?.[u.email]) { console.log(`[deliver] EMAIL REDIRECT: digest for ${u.email} sent to ${deps.redirect[u.email]} (temporary override)`); await pool.query("insert into runs (stage, stats, finished_at) values ('deliver', $1, now())", [{ redirect: true, user: u.email, to: deps.redirect[u.email] }]).catch(() => undefined); }
    const sent = await deps.mailer.send({
      from: deps.from, to: deps.redirect?.[u.email] ?? u.email, subject: msg.subject, html: msg.html, text: msg.text,
      headers: unsubscribe ? { "List-Unsubscribe": `<${unsubscribe}>`, ...(unsubscribe.startsWith("https:") ? { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {}) } : {},
    });

    sentId = sent.id;
    // remember exactly what was shown (link after the live check, that link's location): the Sheet renders from the same values
    for (const it of items) await pool.query("update matches set link_url=$3, shown_location=$4 where user_id=$1 and posting_id=$2", [userId, it.postingId, it.url, it.office]);
    // the position each item held in this digest (position bias, later) and which digest showed it
    for (const [i, it] of items.entries()) await pool.query(`update matches set digest_id=$3, digest_position=$4 where user_id=$1 and posting_id = any($2)${deps.redirect?.[u.email] ? " and (digest_id is null or delivered_at is null or digest_id in (select id from digests where redirected_to is not null))" : ""}`, [userId, byId.get(it.postingId)!.members.map((m) => m.id), digestId, i + 1]);
    // mark every copy in each shown group as shown
    const shown = sel.items.flatMap(({ id }) => byId.get(id)!.members.map((m) => m.id));
    await pool.query("update matches set delivered_at = coalesce(delivered_at, now()), last_shown_at = now(), times_shown = times_shown + 1 where user_id=$1 and posting_id = any($2)", [userId, shown]);
    await pool.query("update digests set status='sent', sent_at=now(), provider_id=$2, new_count=$3, still_open_count=$4, redirected_to=$5 where id=$1", [digestId, sent.id, sel.newCount, sel.stillOpenCount, deps.redirect?.[u.email] ?? null]);

    if (deps.sheet) {
      setEgressStage("sheet");
      try { await deps.sheet.sync(pool, userId); }
      catch (e) { await deps.alert(`sheet sync failed for ${u.email}`, (e as Error).message); }
    }
    return { email: u.email, outcome: "sent", newCount: sel.newCount, stillOpenCount: sel.stillOpenCount };
  } catch (e) {
    // Never allow a resend after the email actually went out: bookkeeping failures after send leave the digest 'sent'.
    if (sentId) await pool.query("update digests set status='sent', sent_at=coalesce(sent_at, now()), provider_id=$2, error=$3 where id=$1", [digestId, sentId, `post-send bookkeeping failed: ${(e as Error).message.slice(0, 400)}`]);
    else await pool.query("update digests set status='failed', error=$2 where id=$1", [digestId, (e as Error).message.slice(0, 500)]);
    throw e;
  }
}

/** Follow an aggregator's redirect chain to the employer's own page. Null when blocked / still on the aggregator. */
export async function resolveEmployerUrl(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(8000), headers: { "user-agent": "Mozilla/5.0 (compatible; job-radar/2.0)" } });
    if (!res.ok) return null;
    const host = new URL(res.url).hostname;
    return /(^|\.)adzuna\./i.test(host) ? null : res.url;
  } catch { return null; }
}
