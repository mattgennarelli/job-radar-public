/**
 * Reads for the Matches and Tracker screens. The list is the same set as the Google Sheet: the rule is shared with it
 * (core `filterVisible`). Kept small on purpose: one compact row per delivered match (filtered and grouped in memory), then
 * link, location and pay for the one page shown. Requirement evidence is read per job, only when it is opened.
 */
import {
  candidateYoe, displayCompany, filterVisible, fromListRow, groupSimilar, isStale, languageGate, LIST_TEXT_PATTERN, officeShort, ParsedProfile, payShort, postedInfo, postedText, verifySignature,
  type CheckedReq, type CriteriaConfig, type ListRow, type Location, type PostingFacts, type VisibleInput,
} from "@job-radar/core";
import type { Fit } from "./fit";
import type { SupabaseClient } from "@supabase/supabase-js";
import { parseCriteria } from "./criteria";
import { toStatus, type Status } from "./status";

export const PAGE_SIZE = 25;
const BATCH = 1000;
/** the most advanced status represents a group (same order as the Sheet) */
const ADVANCED: Status[] = ["applied", "interested", "not_interested", "new"];

export interface IndexRow {
  posting_id: string; status: string; notes: string | null; delivered_at: string; digest_position: number | null; link_url: string | null;
  category: string | null; marks?: Fit; company: string; title: string; locations: Location[];
  closed?: boolean; recheck?: boolean;
}
export interface Group { id: string; ids: string[]; company: string; title: string; category: string; status: Status; notes: string; deliveredAt: string; closed: boolean; recheck: boolean; marks: Fit }

export function groupRows(rows: IndexRow[]): Group[] {
  const places = new Set<string>();
  for (const r of rows) for (const l of r.locations) for (const v of [l.city, l.state, l.country]) for (const w of (v ?? "").toLowerCase().split(/[\s,]+/)) if (w) places.add(w);
  const items = rows.map((r) => ({ ...r, category: r.category ?? "Other" }));
  const newestFirst = (a: IndexRow, b: IndexRow) => b.delivered_at.localeCompare(a.delivered_at) || (a.digest_position ?? 999) - (b.digest_position ?? 999) || a.posting_id.localeCompare(b.posting_id);
  return groupSimilar(items, places)
    .map((members) => {
      // represent the group by an open posting, then by the one whose link was actually sent
      const rep = [...members].sort((a, b) => Number(!!a.closed) - Number(!!b.closed) || Number(!!b.link_url) - Number(!!a.link_url) || newestFirst(a, b))[0]!;
      const statuses = members.map((m) => toStatus(m.status));
      return {
        rep, group: {
          id: rep.posting_id, ids: members.map((m) => m.posting_id), company: displayCompany(rep.company), title: rep.title, category: rep.category,
          status: ADVANCED.find((s) => statuses.includes(s)) ?? "new", notes: rep.notes || members.find((m) => m.notes)?.notes || "", deliveredAt: rep.delivered_at,
          closed: members.every((m) => m.closed), recheck: !!rep.recheck, marks: rep.marks ?? { met: 0, partial: 0, not_met: 0, unclear: 0 },
        } satisfies Group,
      };
    })
    .sort((a, b) => newestFirst(a.rep, b.rep))
    .map((x) => x.group);
}

const one = <T,>(v: T | T[] | null | undefined): T | undefined => (Array.isArray(v) ? v[0] : (v ?? undefined));
const fail = (what: string, message: string): never => { throw new Error(`could not load ${what}: ${message}`); };

export interface UserContext { crit: CriteriaConfig | null; resumeText: string; candYoe: number | null; sig: string; priorSigs: string[] }

export async function loadContext(db: SupabaseClient): Promise<UserContext> {
  const [c, p] = await Promise.all([
    db.from("criteria").select("config, prior_sigs").maybeSingle(),
    db.from("profiles").select("resume_text, parsed_profile, version").maybeSingle(),
  ]);
  if (c.error) fail("your criteria", c.error.message);
  if (p.error) fail("your profile", p.error.message);
  const crit = c.data ? parseCriteria(c.data.config) : null;
  const resumeText: string = p.data?.resume_text ?? "";
  return {
    crit, resumeText,
    candYoe: crit && p.data ? candidateYoe(resumeText, ParsedProfile.parse(p.data.parsed_profile ?? {})) : null,
    sig: crit ? verifySignature(p.data?.version ?? 1, crit.categories) : "",
    priorSigs: (c.data?.prior_sigs as string[] | undefined) ?? [],
  };
}

type Row = VisibleInput & { posting_id: string; delivered_at: string; digest_position: number | null; sent: boolean; closed: boolean };

export async function loadGroups(db: SupabaseClient, o: { includeClosed?: boolean; now?: Date; context?: UserContext } = {}): Promise<Group[]> {
  const ctx = o.context ?? (await loadContext(db));
  const rows: ListRow[] = [];
  for (let from = 0; ; from += BATCH) {
    const { data, error } = await db.rpc("web_match_index", { p_include_closed: !!o.includeClosed, p_text_pattern: LIST_TEXT_PATTERN, p_sig: ctx.sig, p_prior_sigs: ctx.priorSigs }).range(from, from + BATCH - 1);
    if (error) fail("matches", error.message);
    rows.push(...((data ?? []) as ListRow[]));
    if ((data?.length ?? 0) < BATCH) break;
  }
  return buildGroups(rows, ctx, o.now ?? new Date());
}

const fitOf = (reqs: CheckedReq[]): Fit => {
  const f = { met: 0, partial: 0, not_met: 0, unclear: 0 };
  for (const r of reqs) if (r.type === "required" && r.kind !== "soft") f[r.status]++;
  return f;
};

/** Compact rows -> the grouped list the Sheet would show. Pure. */
export function buildGroups(index: ListRow[], ctx: UserContext, now: Date): Group[] {
  const rows: Row[] = index.map((r) => ({
    ...fromListRow(r, ctx.resumeText), posting_id: r.id, delivered_at: new Date(r.at * 1000).toISOString(), digest_position: r.pos ?? null,
    sent: !!(r.stored || r.sent), closed: !!r.closed, recheck: !!r.rc,
  }));
  const visible = filterVisible(rows, { crit: ctx.crit, candYoe: ctx.candYoe, now, resumeText: ctx.resumeText });
  const groups = groupRows(visible.map((r) => ({
    posting_id: r.posting_id, status: r.status, notes: r.notes, delivered_at: r.delivered_at, digest_position: r.digest_position, link_url: r.sent ? "sent" : null,
    marks: fitOf(r.vr.requirements), company: r.company, title: r.title, category: r.vr.category, locations: r.facts.locations, closed: r.closed, recheck: r.recheck,
  })));
  // as in the Sheet: an untouched job older than the user's limit (with no deadline ahead) drops off the list
  const maxAge = ctx.crit?.rank.max_age_days ?? 180;
  const byId = new Map(visible.map((r) => [r.posting_id, r]));
  return groups.filter((g) => g.status !== "new" || !!g.notes || g.closed
    || !g.ids.every((id) => { const r = byId.get(id)!; return isStale(postedInfo(r.posted ?? null, r.last_seen).ageDays, r.facts.deadline, now, maxAge); }));
}

export interface Card extends Group { url: string; location: string; pay: string; posted: string }

/** Link, location, pay and posted date for the jobs on one page. */
export async function loadCards(db: SupabaseClient, groups: Group[]): Promise<Card[]> {
  if (!groups.length) return [];
  const { data, error } = await db.from("matches")
    .select("posting_id, link_url, shown_location, postings!inner(url, posted, last_seen, posting_extracts(pay_min:facts->pay_min, pay_max:facts->pay_max, pay_period:facts->pay_period, pay_currency:facts->pay_currency, locations:facts->locations, workplace))")
    .in("posting_id", groups.map((g) => g.id));
  if (error) fail("match details", error.message);
  const byId = new Map(((data ?? []) as any[]).map((r) => [r.posting_id as string, r]));
  return groups.flatMap((g) => {
    const r = byId.get(g.id);
    if (!r) return [];
    const p = one<any>(r.postings)!;
    const x = one<any>(p.posting_extracts) ?? {};
    const facts = { ...x, locations: x.locations ?? [] } as PostingFacts;
    const pay = payShort(facts);
    return [{
      ...g,
      url: (r.link_url as string | null) ?? (p.url as string),            // links come from the database only
      location: (r.shown_location as string | null) ?? officeShort(facts.locations, [], facts.workplace),
      pay: pay === "pay not listed" ? "Pay not listed" : pay,
      posted: postedText(postedInfo(p.posted, new Date(p.last_seen))),
    }];
  });
}

export interface Requirement { text: string; preferred: boolean; status: CheckedReq["status"]; evidence: string[]; note: string }

/** One job's requirements with the resume lines behind them; read when the user opens it. */
export async function loadRequirements(db: SupabaseClient, postingId: string): Promise<Requirement[]> {
  const [match, profile] = await Promise.all([
    db.from("matches").select("requirements:verify_result->requirements").eq("posting_id", postingId).maybeSingle(),
    db.from("profiles").select("resume_text").maybeSingle(),       // language requirements are judged against the resume, as in the email
  ]);
  if (match.error) fail("the requirements", match.error.message);
  if (profile.error) fail("your profile", profile.error.message);
  const reqs = languageGate(((match.data as { requirements?: CheckedReq[] } | null)?.requirements ?? []), profile.data?.resume_text ?? "");
  return reqs.filter((q) => q.kind !== "soft").map((q) => ({ text: q.text, preferred: q.type === "preferred", status: q.status, evidence: (q.cited ?? []).map((c) => c.text), note: q.note }));
}
