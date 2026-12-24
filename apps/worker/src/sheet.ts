import { parseCriteria } from "./metros.js";
import {
  candidateYoe, CriteriaConfig, firstSentence, groupSimilar, sameCountry, labelOf, missingShort, officeShort, ParsedProfile, payShort, pickRepresentative, postedInfo, preferredGeos,
  languageGate, enabledCategories, filterVisible, isRecheck, verifySignature, isStale, matchLabel, isGeneralApplication, summarizeRequirements, type CheckedReq, type Geo, type PostingFacts, type CategoryFit, type LevelFit, sameJob, originalPosted
} from "@job-radar/core";
import type pg from "pg";
import { slimFacts } from "./db.js";
import { mergeNotes, mergeStatus } from "./sheet-merge.js";
import { STALE_EXCLUDE_DAYS } from "./stale.js";

/** Layout of one tab; the real adapter applies it idempotently (widths, hidden columns, freeze, filter, validation, colors, row height). */
export interface TabSpec {
  title: string;
  headers: string[];
  widthsPx: number[];
  hiddenCols: number[];
  frozenCols: number;
  filter: boolean;
  /** fixed row height; omit when a column wraps (rows then auto-fit) */
  rowHeightPx?: number;
  /** columns that wrap instead of clip */
  wrapCols?: number[];
  /** column index holding the Status dropdown (colored) */
  statusCol?: number;
  /** column index holding "Open?"; rows starting with "Closed" are grayed */
  openCol?: number;
  /** column of ✅/🟡/❌/❓ icons: also tinted so the status reads even where emoji fonts are missing */
  iconCol?: number;
  /** columns stored as plain text so Sheets never reinterprets them */
  textCols?: number[];
  /** columns written as raw values (no auto-linking of things like "Observe.AI") */
  rawCols?: number[];
  /** columns holding real date values (serial numbers) shown as "mmm d" so they sort and filter as dates */
  dateCols?: number[];
}

export interface ReplaceOpts {
  /** 0-based data-row indexes that are shaded block headers (Details tab) */
  headerRows?: number[];
  /** 0-based data-row indexes that are thin blank separators */
  spacerRows?: number[];
  /** hover notes: 0-based data row + column */
  cellNotes?: { row: number; col: number; text: string }[];
}

/** Minimal Google Sheets surface; injectable so tests never touch the network. */
export interface SheetsApi {
  /** create the tab if missing, then (re)apply its layout; returns the tab's gid */
  ensureTab(spreadsheetId: string, spec: TabSpec): Promise<number>;
  getValues(spreadsheetId: string, range: string): Promise<string[][]>;
  /** replace the whole tab content (header + rows) and reset row heights */
  replaceAll(spreadsheetId: string, spec: TabSpec, rows: string[][], opts?: ReplaceOpts): Promise<void>;
}
export interface SheetSyncResult { inserted: number; closedUpdated: number; refreshed: number; statusFromSheet: number; notesFromSheet: number; migrated: boolean; detailRows: number; rewroteJobs: boolean; rewroteDetails: boolean; hidden: number; dismissed: number }
export interface SheetSync { sync(pool: pg.Pool, userId: string): Promise<SheetSyncResult> }

export const JOBS = "Jobs";
export const DETAILS = "Details";
export const J = { status: 0, added: 1, company: 2, role: 3, location: 4, pay: 5, type: 6, match: 7, missing: 8, posted: 9, deadline: 10, apply: 11, open: 12, notes: 13, score: 14, id: 15, sig: 16 } as const;
export const JOBS_SPEC: TabSpec = {
  title: JOBS,
  headers: ["Status", "Added", "Company", "Role", "Location", "Pay", "Type", "Match", "Missing", "Posted", "Deadline", "Apply", "Open?", "Notes", "Score", "id", "sig"],
  widthsPx: [100, 70, 150, 270, 140, 120, 200, 130, 340, 80, 80, 60, 100, 260, 50, 80, 50],
  hiddenCols: [J.score, J.id, J.sig], textCols: [J.company, J.role], dateCols: [J.added, J.posted, J.deadline], rawCols: [J.company, J.role],
  frozenCols: 4, filter: true, rowHeightPx: 21, statusCol: J.status, openCol: J.open,
};
export const D = { requirement: 0, status: 1, resume: 2, id: 3 } as const;
export const DETAILS_SPEC: TabSpec = {
  title: DETAILS,
  headers: ["Requirement", "Status", "Resume line", "job id"],
  widthsPx: [340, 70, 640, 80],
  hiddenCols: [D.id], frozenCols: 0, filter: false, wrapCols: [D.resume], iconCol: D.status,
};

/** The Status dropdown: New, Interested, Applied, Not interested. "Interviewing" / "Pass" (the older list) are still read, never offered. */
export const STATUS_CHOICES = ["New", "Interested", "Applied", "Not interested"];
const STATUS_TO_DB: Record<string, string> = { new: "new", interested: "interested", applied: "applied", "not interested": "not_interested", interviewing: "interviewing", pass: "not_interested" };
const DB_TO_STATUS: Record<string, string> = { new: "New", interested: "Interested", applied: "Applied", interviewing: "Applied", pass: "Not interested", not_interested: "Not interested" };
const STATUS_ORDER = ["interviewing", "applied", "interested", "not_interested", "pass", "new"];       // the most advanced status represents a group
const ICON: Record<CheckedReq["status"], string> = { met: "✅", partial: "🟡", not_met: "❌", unclear: "❓" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const colLetter = (i: number) => String.fromCharCode(65 + i);
/** A database status as it reads back from the Sheet (e.g. interviewing shows as Applied). */
const shownStatus = (s: string) => STATUS_TO_DB[(DB_TO_STATUS[s] ?? "New").toLowerCase()]!;
const monthDay = (d: Date) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
/** Google Sheets date serial (days since 1899-12-30) for the UTC calendar day of d: stored as a number, shown "mmm d". */
export const dateSerial = (d: Date) => String(Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 864e5) + 25569);

export interface SheetMatch {
  posting_id: string; url: string; company: string; title: string; closed_at: Date | null; /** its source hasn't been read for 7+ days: we can't say it is still open */ unverified?: boolean; status: string; notes: string | null; /** what the Sheet held at the last sync */ sheet_status?: string | null; sheet_notes?: string | null; delivered_at: Date; score: number;
  posted?: string | null; last_seen?: Date;
  /** posting's own location text, and what the digest showed (link after live check + that link's location) */
  location?: string | null; link_url?: string | null; shown_location?: string | null; via_aggregator?: boolean;
  /** presentation shared with the email: display company, linked location */
  shownLoc?: string;
  /** verified before the latest profile / category edit */ recheck?: boolean; verify_sig?: string | null;
  facts: PostingFacts; vr: { category: string; category_fit?: CategoryFit; level_fit?: LevelFit; role_summary: string; fit?: number; requirements: CheckedReq[] };
}

/** One row of the Jobs tab = one email entry: postings of the same company and title (different locations) are one group. */
export interface SheetGroup { rep: SheetMatch; members: SheetMatch[]; status: string; notes: string }

const oneLine = (s: string, max: number) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t; };
const esc = (s: string) => s.replace(/"/g, '""');
const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16); };
const countryLabel = (c: string) => (/^(united states( of america)?|usa)$/i.test(c) ? "US" : c.length > 12 ? `${c.slice(0, 11)}…` : c);

const places = (ms: SheetMatch[]) => { const p = new Set<string>(); for (const m of ms) for (const l of m.facts.locations) for (const v of [l.city, l.state, l.country]) for (const w of (v ?? "").toLowerCase().split(/[\s,]+/)) if (w) p.add(w); return p; };

/** Group delivered matches exactly as the digest does. The representative is the posting already in the sheet (so Status/Notes stay put), else the one in the user's preferred place. */
export function makeGroups(ms: SheetMatch[], o: { preferred: Geo[]; summaryThreshold: number; keepIds?: string[]; homeCountry?: string | null }): SheetGroup[] {
  return groupSimilar(ms.map((m) => ({ ...m, category: m.vr.category, summary: firstSentence(m.vr.role_summary) })), places(ms), { summaryThreshold: o.summaryThreshold }).map((g) => {
    const open = g.filter((m) => !m.closed_at), sure = open.filter((m) => !m.unverified);   // a repost: link the live posting, not the closed one
    const rep = pickRepresentative(sure.length ? sure : open.length ? open : g, o.preferred, o.homeCountry ?? null);          // title, pay, location and requirements come from the posting in the user's preferred place
    const members = [rep, ...g.filter((m) => m !== rep)];
    const status = STATUS_ORDER.find((s) => members.some((m) => m.status === s)) ?? "new";
    return { rep, members, status, notes: rep.notes || members.find((m) => m.notes)?.notes || "" };
  });
}

/** "Remote: US, CA, TW" for remote roles posted per country; otherwise the usual short office text over every member's locations. */
export function groupLocation(g: SheetGroup, preferred: Geo[], homeCountry: string | null = null): string {
  const one = (m: SheetMatch) => officeShort(m.facts.locations, preferred, m.facts.workplace);
  if (g.members.length === 1) {
    const r = one(g.rep);
    if (r !== "Remote") return r;
    const c = g.rep.facts.locations.find((l) => l.country)?.country;
    return c ? `Remote (${countryLabel(c)})` : r;
  }
  const countries = g.members.map((m) => (one(m) === "Remote" ? m.facts.locations.find((l) => l.country)?.country : undefined));
  if (countries.every(Boolean)) { const cs = [...new Set(countries as string[])].sort((a, b) => Number(sameCountry(b, homeCountry)) - Number(sameCountry(a, homeCountry))); return `Remote: ${cs.map(countryLabel).join(", ")}`; }
  return officeShort(g.members.flatMap((m) => m.facts.locations), preferred, g.rep.facts.workplace);
}

/** The line shown in the Match cell's hover note: required and preferred items by short label, ✅ / 🟡 / ❌ only. */
export function matchNote(m: SheetMatch): string {
  const sum = summarizeRequirements(m.vr.requirements, 0);
  const lines = m.vr.requirements.filter((q) => q.kind !== "soft" && q.status !== "unclear").map((q) => `${ICON[q.status]} ${labelOf(q)}${q.type === "preferred" ? " (pref.)" : ""}`);
  return [isGeneralApplication(m.title) ? "General application" : matchLabel(sum), ...lines].join("\n");
}

export interface JobCtx { homeCountry?: string | null; preferred: Geo[]; candidateYoe: number | null; anchor: Date }

/** One compact row per group: plain short values only. `matchLink` = the =HYPERLINK that jumps to the group's block in Details. */
export function jobRow(g: SheetGroup, ctx: JobCtx, matchLink?: (text: string) => string): string[] {
  const m = g.rep;
  const sum = summarizeRequirements(m.vr.requirements, 99, { facts: m.facts, candidateYoe: ctx.candidateYoe });
  const r: string[] = new Array(JOBS_SPEC.headers.length).fill("");
  r[J.status] = DB_TO_STATUS[g.status] ?? "New";
  const twins = g.members.filter((x) => x === m || sameJob(x, m));                  // a reposted job keeps its first Added and Posted dates
  r[J.added] = dateSerial(new Date(Math.min(...twins.map((x) => +x.delivered_at))));
  r[J.company] = m.company;
  r[J.role] = m.title;
  r[J.location] = m.shownLoc ?? groupLocation(g, ctx.preferred, ctx.homeCountry);
  { const p = payShort(m.facts); r[J.pay] = p === "pay not listed" ? "not listed" : p; }
  r[J.type] = m.vr.category;
  const text = isGeneralApplication(m.title) ? "General application" : sum.total ? matchLabel(sum) : "";
  r[J.match] = text && matchLink ? matchLink(text) : text;
  r[J.missing] = missingShort(sum.missing, 60);
  { const pi = postedInfo(originalPosted(twins.map((x) => ({ posted: x.posted ?? null, last_seen: x.last_seen ?? ctx.anchor }))), m.last_seen ?? ctx.anchor); r[J.posted] = pi.date ? dateSerial(pi.date) : pi.label; }
  r[J.deadline] = m.facts.deadline ? dateSerial(new Date(`${m.facts.deadline}T00:00:00Z`)) : "";
  r[J.apply] = `=HYPERLINK("${esc(m.url)}","Apply")`;
  r[J.open] = m.closed_at ? `Closed ${monthDay(m.closed_at)}` : `${m.unverified ? "Unverified" : "Open"}${m.recheck ? " · being re-checked" : ""}`;
  r[J.notes] = g.notes;
  r[J.score] = String(m.score);
  r[J.id] = m.posting_id;
  r[J.sig] = hash(matchNote(m));
  return r;
}

/** One row per requirement: short label, status icon, ONE cited resume line (truncated). Company/Role live in the block header. */
export function detailRows(m: SheetMatch): string[][] {
  return m.vr.requirements.map((q) => {
    const row: string[] = new Array(DETAILS_SPEC.headers.length).fill("");
    row[D.requirement] = `${labelOf(q)}${q.type === "preferred" ? " (pref.)" : ""}${q.kind === "soft" ? " (soft)" : ""}`;
    row[D.status] = ICON[q.status];
    row[D.resume] = q.cited[0] ? oneLine(q.cited[0].text, 150) : "— not on resume";
    return row;
  });
}

/** Details tab: per group a shaded header ("Company — Role · Tier B · 3/4 required"), the other postings of the group, its requirements, then one blank row. */
export function detailBlocks(gs: SheetGroup[], ctx: JobCtx): { rows: string[][]; headerRows: number[]; spacerRows: number[]; startRow: Map<string, number>; requirementRows: number } {
  const rows: string[][] = [], headerRows: number[] = [], spacerRows: number[] = [], startRow = new Map<string, number>();
  let requirementRows = 0;
  const blank = () => new Array(DETAILS_SPEC.headers.length).fill("");
  gs.forEach((g, i) => {
    if (i > 0) { spacerRows.push(rows.length); rows.push(blank()); }
    const m = g.rep;
    const sum = summarizeRequirements(m.vr.requirements, 0);
      const head = blank();
    head[D.requirement] = `${m.company} — ${m.title} · ${isGeneralApplication(m.title) ? "General application" : sum.total ? matchLabel(sum) : "no requirements listed"}`;
    head[D.id] = m.posting_id;
    headerRows.push(rows.length); startRow.set(m.posting_id, rows.length + 2);    // +2: sheet rows are 1-based and row 1 is the header
    rows.push(head);
    for (const o of g.members.slice(1)) {
      const r = blank();
      r[D.requirement] = `Also posted: ${groupLocation({ rep: o, members: [o], status: g.status, notes: "" }, ctx.preferred, ctx.homeCountry)}`;
      r[D.resume] = `=HYPERLINK("${esc(o.url)}","Open posting")`;
      rows.push(r);
    }
    const d = detailRows(m);
    requirementRows += d.length;
    rows.push(...d);
  });
  return { rows, headerRows, spacerRows, startRow, requirementRows };
}

/** Jobs order: the stage-1 score, highest first (the email's order), then Posted newest first (unknown / "30+ days" last), then Company A-Z. */
export function sortGroups(gs: SheetGroup[]): SheetGroup[] {
  const posted = (g: SheetGroup) => { const d = postedInfo(g.rep.posted ?? null, g.rep.last_seen ?? new Date(0)).date; return d ? d.getTime() : -Infinity; };
  return [...gs].sort((a, b) =>
    b.rep.score - a.rep.score || posted(b) - posted(a) || a.rep.company.localeCompare(b.rep.company, "en", { sensitivity: "base" }) || a.rep.posting_id.localeCompare(b.rep.posting_id));
}

/** Everything both tabs show, in order, from the groups. Pure: the same input always yields the same cells. */
export function buildSheetRows(gs: SheetGroup[], ctx: JobCtx, detailsGid: number) {
  const sorted = sortGroups(gs);
  const blocks = detailBlocks(sorted, ctx);
  const jobs = sorted.map((g) => jobRow(g, ctx, (text) => `=HYPERLINK("#gid=${detailsGid}&range=A${blocks.startRow.get(g.rep.posting_id)}","${text}")`));
  const cellNotes = sorted.map((g, row) => ({ row, col: J.match, text: matchNote(g.rep) }));
  return { sorted, jobs, blocks, cellNotes };
}

/** Header of the pre-redesign layout (19 columns, Score in column B). */
const isLegacyHeader = (h: string[] | undefined) => !!h && h.length >= 19 && h[1] === "Score";
const LEGACY = { status: 0, notes: 17, id: 18 };
const pad = (r: string[] | undefined, n: number) => Array.from({ length: n }, (_, i) => r?.[i] ?? "");
const sameRow = (a: string[] | undefined, b: string[], n: number) => pad(a, n).every((v, i) => v === b[i]);

/** Where Status / Notes / id live in whatever layout the sheet currently has (by header name; the 19-column legacy layout by position). */
function locate(header: string[] | undefined): { status: number; notes: number; id: number; current: boolean } | null {
  if (!header?.length) return null;
  if (isLegacyHeader(header)) return { ...LEGACY, current: false };
  const status = header.indexOf("Status"), notes = header.indexOf("Notes"), id = header.findIndex((h) => h.toLowerCase() === "id");
  if (status < 0 || id < 0) return null;
  return { status, notes, id, current: JOBS_SPEC.headers.length === header.length && JOBS_SPEC.headers.every((h, i) => header[i] === h) };
}

/** The groups a user's rules show: the digest's cuts recomputed from stored fit and facts. Rows the user already acted on always stay. */
export function visibleGroups<M extends SheetMatch & { last_seen: Date; posted: string | null }>(all: M[], o: { crit: CriteriaConfig | null; preferred: Geo[]; candYoe: number | null; now: Date; keepIds?: string[]; resumeText?: string }) {
  const { crit } = o;
  const visible = filterVisible(all, o);
  const ctx: JobCtx = { homeCountry: crit?.rank.preferred_country ?? null, preferred: o.preferred, candidateYoe: o.candYoe, anchor: o.now };
  const groups = makeGroups(visible, { preferred: o.preferred, summaryThreshold: crit?.output.similar_summary_threshold ?? 0.7, keepIds: o.keepIds, homeCountry: crit?.rank.preferred_country ?? null });
  return { groups, ctx, hidden: all.length - visible.length };
}

/** Rank / tier context for one user, from the same criteria and profile the digest uses. */
async function userContext(pool: pg.Pool, userId: string) {
  const u = (await pool.query<{ sheet_id: string | null; config: unknown; resume_text: string; parsed_profile: unknown; prior_sigs: string[] | null; pv: number | null }>(
    "select u.sheet_id, c.config, p.resume_text, p.parsed_profile, c.prior_sigs, p.version pv from users u left join criteria c on c.user_id=u.id left join profiles p on p.user_id=u.id where u.id=$1", [userId])).rows[0];
  return u;
}

/**
 * Tracker export. Status and Notes are user-owned and editable both here and in the web dashboard:
 *  - code never invents them: a cell changed since the last sync is saved to matches.status / matches.notes, an unchanged cell takes whatever
 *    the database now holds (see sheet-merge.ts); an edit on a grouped row applies to every posting in the group;
 *  - rows are keyed by the hidden id column, so deleting a row is safe (it returns once) and the layout can change underneath
 *    (an older layout is migrated: Status/Notes saved to the database, tab rebuilt from the database);
 *  - the tab is rewritten only when its content differs from what code would write, so an unchanged sync touches nothing.
 * One row per email entry (same company + title = one group); jobs the user's rules now cut disappear unless the user already acted on them.
 * The "Details" tab is fully code-owned: a block per job, same order as Jobs.
 */
export function makeSheetSync(api: SheetsApi, preferredFor: (crit: unknown) => Geo[] = (cfg) => (cfg ? preferredGeos(parseCriteria(cfg)) : [])): SheetSync {
  return {
    async sync(pool, userId) {
      const user = await userContext(pool, userId);
      const out: SheetSyncResult = { inserted: 0, closedUpdated: 0, refreshed: 0, statusFromSheet: 0, notesFromSheet: 0, migrated: false, detailRows: 0, rewroteJobs: false, rewroteDetails: false, hidden: 0, dismissed: 0 };
      if (!user?.sheet_id) return out;
      const sid = user.sheet_id;
      const crit = user.config ? parseCriteria(user.config) : null;
      const preferred = preferredFor(user.config);
      const candYoe = crit && user.resume_text != null ? candidateYoe(user.resume_text, ParsedProfile.parse(user.parsed_profile ?? {})) : null;
      const now = new Date();

      const loc = locate((await api.getValues(sid, `${JOBS}!A1:S1`))[0]);
      const all = (await pool.query<SheetMatch & { filter_pass: boolean; last_seen: Date; posted: string | null }>(
        `select m.posting_id, coalesce(src.last_ok_at, src.created_at) < $2::timestamptz - make_interval(days => ${STALE_EXCLUDE_DAYS}) unverified, p.url, p.company, p.title, p.location, p.via_aggregator, m.link_url, m.shown_location, p.closed_at, p.posted, p.last_seen, m.status, m.notes, m.sheet_status, m.sheet_notes, m.delivered_at, m.verify_sig, m.score::float score, m.verify_result vr, ${slimFacts("e")} facts
           from matches m join postings p on p.id=m.posting_id join sources src on src.id=p.source_id join posting_extracts e on e.posting_id=m.posting_id
          where m.user_id=$1 and m.delivered_at is not null and m.dismissed_at is null`, [userId, now])).rows;
      const sig = crit ? verifySignature(user.pv ?? 1, crit.categories) : "";
      for (const m of all) { m.vr.requirements = languageGate(m.vr.requirements, user.resume_text ?? ""); m.recheck = isRecheck(m.verify_sig, sig, user.prior_sigs); }
      const existing = loc ? (await api.getValues(sid, `${JOBS}!A2:S`)) : [];
      const byId = new Map(existing.filter((r) => r[loc!.id]).map((r) => [r[loc!.id]!, r]));

      /** Merge one Sheet row into the postings it stands for. Each write is compare-and-set, so a dashboard edit made mid-sync is not overwritten. */
      const merge = async (sr: string[], members: SheetMatch[], shown: { status: string; notes: string }, notesCol: number) => {
        const known = members.find((m) => m.sheet_status != null);
        const base = { status: known?.sheet_status ?? "new", notes: known?.sheet_notes ?? "" };
        const cell = STATUS_TO_DB[(sr[loc!.status] ?? "").trim().toLowerCase()];
        const status = mergeStatus(cell, shownStatus(shown.status), base.status);
        if (status !== shownStatus(shown.status)) {
          for (const m of members) {
            await pool.query("update matches set status=$3, status_changed_at=now() where user_id=$1 and posting_id=$2 and status=$4", [userId, m.posting_id, status, m.status]);
            m.status = status;
          }
          shown.status = status; out.statusFromSheet++;
        }
        if (notesCol < 0) return;
        const notes = mergeNotes((sr[notesCol] ?? "").trim(), shown.notes, base.notes);
        if (notes === shown.notes) return;
        for (const m of members) {
          await pool.query("update matches set notes=$3 where user_id=$1 and posting_id=$2 and notes is not distinct from $4", [userId, m.posting_id, notes || null, m.notes]);
          m.notes = notes || null;
        }
        shown.notes = notes; out.notesFromSheet++;
      };

      // 1a. other layouts: each old row is one posting; merge its Status/Notes into that posting
      if (loc && !loc.current) for (const m of all) {
        const sr = byId.get(m.posting_id);
        if (sr) await merge(sr, [m], { status: m.status, notes: m.notes ?? "" }, loc.notes);
      }

      // 2. what the user's rules show: same cuts the digest applies, recomputed from stored fit and facts. Rows the user already acted on always stay.
      const { groups: allGroups, ctx, hidden } = visibleGroups(all, { crit, preferred, candYoe, now, resumeText: user.resume_text ?? undefined, keepIds: existing.map((r) => r[loc?.id ?? -1] ?? "").filter(Boolean) });
      out.hidden = hidden;
      const dismissIds: { ids: string[]; reason: string }[] = [];

      // 1b. current layout: a row is a group; edits apply to the whole group
      if (loc?.current) for (const g of allGroups) {
        const sr = byId.get(g.rep.posting_id) ?? g.members.map((m) => byId.get(m.posting_id)).find(Boolean);   // the row may sit under another member of the group (representative changed)
        if (sr) await merge(sr, g.members, g, loc.notes);
      }

      // 2b. a row that closed or went past max_age_days with nothing in Status/Notes is removed for good (dismissed in the database, so it never returns in a digest, fill or sync)
      const maxAge = crit?.rank.max_age_days ?? 180;
      const groups = allGroups.filter((g) => {
        if (g.status !== "new" || g.notes || g.members.some((m) => m.notes || m.status !== "new")) return true;
        const reason = g.members.every((m) => m.closed_at) ? "closed" : g.members.every((m) => isStale(postedInfo(m.posted ?? null, m.last_seen ?? now).ageDays, m.facts.deadline, now, maxAge)) ? "stale" : null;
        if (!reason) return true;
        dismissIds.push({ ids: g.members.map((m) => m.posting_id), reason });
        return false;
      });
      for (const d of dismissIds) { await pool.query("update matches set dismissed_at=now(), dismissed_reason=$3 where user_id=$1 and posting_id = any($2) and dismissed_at is null", [userId, d.ids, d.reason]); out.dismissed++; }

      await api.ensureTab(sid, JOBS_SPEC);
      const detailsGid = (await api.ensureTab(sid, DETAILS_SPEC)) ?? 0;
      const { jobs, blocks, cellNotes } = buildSheetRows(groups, ctx, detailsGid);

      // 3. Jobs: rewrite only if something differs (content or order)
      const n = JOBS_SPEC.headers.length;
      out.migrated = !!loc && !loc.current;
      const have = loc?.current ? existing : [];
      const haveById = new Map(have.filter((r) => r[J.id]).map((r) => [r[J.id]!, r]));
      for (const want of jobs) {
        const cur = haveById.get(want[J.id]!);
        if (!cur) { out.inserted++; continue; }
        if (sameRow(cur, want, n)) continue;
        if (pad(cur, n)[J.open] !== want[J.open]) out.closedUpdated++; else out.refreshed++;
      }
      const sameOrder = have.length === jobs.length && jobs.every((w, i) => sameRow(have[i], w, n));
      if (!sameOrder) { await api.replaceAll(sid, JOBS_SPEC, jobs, { cellNotes }); out.rewroteJobs = true; }

      // 4. Details: block layout, same order as Jobs
      const dn = DETAILS_SPEC.headers.length;
      const haveD = await api.getValues(sid, `${DETAILS}!A2:D`);
      const headerD = (await api.getValues(sid, `${DETAILS}!A1:D1`))[0];
      const sameD = headerD?.length === dn && DETAILS_SPEC.headers.every((h, i) => headerD[i] === h) && haveD.length === blocks.rows.length && blocks.rows.every((r, i) => sameRow(haveD[i], r, dn));
      if (!sameD) { await api.replaceAll(sid, DETAILS_SPEC, blocks.rows, { headerRows: blocks.headerRows, spacerRows: blocks.spacerRows }); out.rewroteDetails = true; }
      // remember what the Sheet now holds, only after it was written (a failed write must not look like a Sheet edit next time)
      const held = groups.flatMap((g) => g.members.map((m) => ({ id: m.posting_id, status: shownStatus(g.status), notes: g.notes, was: m })))
        .filter((h) => h.was.sheet_status !== h.status || (h.was.sheet_notes ?? "") !== h.notes);
      if (held.length)
        await pool.query("update matches m set sheet_status=h.status, sheet_notes=h.notes from unnest($2::text[], $3::text[], $4::text[]) h(id, status, notes) where m.user_id=$1 and m.posting_id=h.id",
          [userId, held.map((h) => h.id), held.map((h) => h.status), held.map((h) => h.notes)]);
      out.detailRows = blocks.requirementRows;
      return out;
    },
  };
}

/** Real adapter (service account). Created lazily so tests and dry runs don't need Google credentials. */
export async function googleSheetsApi(serviceAccountJson: string): Promise<SheetsApi & { exportPdf(spreadsheetId: string, tab: string): Promise<Buffer>; deleteTab(spreadsheetId: string, tab: string): Promise<void> }> {
  const { google } = await import("googleapis");
  const auth = new google.auth.GoogleAuth({ credentials: JSON.parse(serviceAccountJson.trim().replace(/^(['"])([\s\S]*)\1$/, "$2")), scopes: ["https://www.googleapis.com/auth/spreadsheets"] });
  const sheets = google.sheets({ version: "v4", auth });
  const meta = async (spreadsheetId: string) => (await sheets.spreadsheets.get({ spreadsheetId, fields: "sheets(properties,conditionalFormats)" })).data.sheets ?? [];
  const idOf = async (spreadsheetId: string, tab: string) => (await meta(spreadsheetId)).find((s) => s.properties?.title === tab)?.properties?.sheetId ?? null;
  const rgb = (r: number, g: number, b: number) => ({ red: r / 255, green: g / 255, blue: b / 255 });

  const api = {
    async ensureTab(spreadsheetId: string, spec: TabSpec) {
      const sheet = (await meta(spreadsheetId)).find((s) => s.properties?.title === spec.title);
      if (!sheet) await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: [{ addSheet: { properties: { title: spec.title } } }] } });
      const cur = (await meta(spreadsheetId)).find((s) => s.properties?.title === spec.title)!;
      const id = cur.properties!.sheetId!;
      const ncols = spec.headers.length;
      const requests: object[] = [];
      // drop any previous conditional-format rules so re-applying is idempotent
      for (let i = (cur.conditionalFormats?.length ?? 0) - 1; i >= 0; i--) requests.push({ deleteConditionalFormatRule: { sheetId: id, index: i } });
      requests.push(
        { updateSheetProperties: { properties: { sheetId: id, gridProperties: { frozenRowCount: 1, frozenColumnCount: spec.frozenCols, columnCount: 26 } }, fields: "gridProperties.frozenRowCount,gridProperties.frozenColumnCount,gridProperties.columnCount" } },
        // widths + visibility for every column in the layout; columns beyond it (legacy layout) are hidden
        ...spec.widthsPx.map((px, i) => ({ updateDimensionProperties: { range: { sheetId: id, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 }, properties: { pixelSize: px, hiddenByUser: spec.hiddenCols.includes(i) }, fields: "pixelSize,hiddenByUser" } })),
        { updateDimensionProperties: { range: { sheetId: id, dimension: "COLUMNS", startIndex: ncols, endIndex: 26 }, properties: { hiddenByUser: true }, fields: "hiddenByUser" } },
        // CLIP everywhere, fixed row height, header style
        { repeatCell: { range: { sheetId: id, startRowIndex: 0, endRowIndex: 1000, startColumnIndex: 0, endColumnIndex: 26 }, cell: { userEnteredFormat: { wrapStrategy: "CLIP", verticalAlignment: "MIDDLE" } }, fields: "userEnteredFormat.wrapStrategy,userEnteredFormat.verticalAlignment" } },
        { repeatCell: { range: { sheetId: id, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: 0, endColumnIndex: 26 }, cell: {}, fields: "userEnteredFormat.numberFormat" } },
        ...(spec.textCols ?? []).map((c) => ({ repeatCell: { range: { sheetId: id, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: c, endColumnIndex: c + 1 }, cell: { userEnteredFormat: { numberFormat: { type: "TEXT" } } }, fields: "userEnteredFormat.numberFormat" } })),
        ...(spec.dateCols ?? []).map((c) => ({ repeatCell: { range: { sheetId: id, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: c, endColumnIndex: c + 1 }, cell: { userEnteredFormat: { numberFormat: { type: "DATE", pattern: "mmm d" }, horizontalAlignment: "LEFT" } }, fields: "userEnteredFormat.numberFormat,userEnteredFormat.horizontalAlignment" } })),
        ...(spec.wrapCols ?? []).map((c) => ({ repeatCell: { range: { sheetId: id, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: c, endColumnIndex: c + 1 }, cell: { userEnteredFormat: { wrapStrategy: "WRAP", verticalAlignment: "MIDDLE" } }, fields: "userEnteredFormat.wrapStrategy,userEnteredFormat.verticalAlignment" } })),
        ...(spec.rowHeightPx ? [{ updateDimensionProperties: { range: { sheetId: id, dimension: "ROWS", startIndex: 0, endIndex: 1000 }, properties: { pixelSize: spec.rowHeightPx }, fields: "pixelSize" } }] : []),
        { repeatCell: { range: { sheetId: id, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: ncols }, cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: rgb(238, 238, 242) } }, fields: "userEnteredFormat.textFormat.bold,userEnteredFormat.backgroundColor" } },
        ...(spec.filter ? [{ setBasicFilter: { filter: { range: { sheetId: id, startRowIndex: 0, startColumnIndex: 0, endColumnIndex: ncols } } } }] : []),
      );
      if (spec.statusCol != null) {
        requests.push({ setDataValidation: { range: { sheetId: id, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: spec.statusCol, endColumnIndex: spec.statusCol + 1 }, rule: { condition: { type: "ONE_OF_LIST", values: STATUS_CHOICES.map((v) => ({ userEnteredValue: v })) }, showCustomUi: true, strict: false } } });
        const colors: [string, ReturnType<typeof rgb>][] = [["New", rgb(255, 243, 205)], ["Interested", rgb(207, 226, 255)], ["Applied", rgb(209, 231, 221)], ["Not interested", rgb(222, 222, 222)]];
        let idx = 0;
        for (const [text, bg] of colors)
          requests.push({ addConditionalFormatRule: { index: idx++, rule: { ranges: [{ sheetId: id, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: spec.statusCol, endColumnIndex: spec.statusCol + 1 }], booleanRule: { condition: { type: "TEXT_EQ", values: [{ userEnteredValue: text }] }, format: { backgroundColor: bg } } } } });
      }
      if (spec.iconCol != null) {
        const tints: [string, ReturnType<typeof rgb>][] = [["✅", rgb(200, 230, 201)], ["🟡", rgb(255, 236, 179)], ["❌", rgb(244, 199, 195)], ["❓", rgb(224, 224, 224)]];
        let k = 0;
        for (const [icon, bg] of tints)
          requests.push({ addConditionalFormatRule: { index: k++, rule: { ranges: [{ sheetId: id, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: spec.iconCol, endColumnIndex: spec.iconCol + 1 }], booleanRule: { condition: { type: "TEXT_EQ", values: [{ userEnteredValue: icon }] }, format: { backgroundColor: bg } } } } });
        requests.push({ repeatCell: { range: { sheetId: id, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: spec.iconCol, endColumnIndex: spec.iconCol + 1 }, cell: { userEnteredFormat: { horizontalAlignment: "CENTER" } }, fields: "userEnteredFormat.horizontalAlignment" } });
      }
      if (spec.openCol != null)
        requests.push({ addConditionalFormatRule: { index: 0, rule: { ranges: [{ sheetId: id, startRowIndex: 1, endRowIndex: 1000, startColumnIndex: 0, endColumnIndex: ncols }], booleanRule: { condition: { type: "CUSTOM_FORMULA", values: [{ userEnteredValue: `=LEFT($${colLetter(spec.openCol)}2,6)="Closed"` }] }, format: { backgroundColor: rgb(236, 236, 236), textFormat: { foregroundColor: rgb(140, 140, 140) } } } } } });
      await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });
      return id;
    },
    async getValues(spreadsheetId: string, range: string) {
      const r = await sheets.spreadsheets.values.get({ spreadsheetId, range, valueRenderOption: "FORMULA" });
      return (r.data.values ?? []).map((row) => row.map((c) => String(c)));
    },
    async replaceAll(spreadsheetId: string, spec: TabSpec, rows: string[][], opts: ReplaceOpts = {}) {
      await sheets.spreadsheets.values.clear({ spreadsheetId, range: `${spec.title}!A1:Z` });
      const raw = new Set(spec.rawCols ?? []);
      const colRange = (c: number) => `${spec.title}!${colLetter(c)}2:${colLetter(c)}${rows.length + 1}`;
      // formulas / numbers-as-text go through USER_ENTERED; raw columns (company, role) are written verbatim so nothing auto-links
      await sheets.spreadsheets.values.update({ spreadsheetId, range: `${spec.title}!A1`, valueInputOption: "USER_ENTERED", requestBody: { values: [spec.headers, ...rows.map((r) => r.map((v, c) => (raw.has(c) ? "" : v)))] } });
      if (raw.size && rows.length)
        await sheets.spreadsheets.values.batchUpdate({ spreadsheetId, requestBody: { valueInputOption: "RAW", data: [...raw].map((c) => ({ range: colRange(c), values: rows.map((r) => [r[c] ?? ""]) })) } });
      const id = (await idOf(spreadsheetId, spec.title))!;
      const total = Math.max(1000, rows.length + 2);
      const requests: object[] = [];
      // writing values can reset cell formats: (re)apply the date format after the data is in
      for (const c of spec.dateCols ?? [])
        requests.push({ repeatCell: { range: { sheetId: id, startRowIndex: 1, endRowIndex: total, startColumnIndex: c, endColumnIndex: c + 1 }, cell: { userEnteredFormat: { numberFormat: { type: "DATE", pattern: "mmm d" }, horizontalAlignment: "LEFT" } }, fields: "userEnteredFormat.numberFormat,userEnteredFormat.horizontalAlignment" } });
      if (opts.headerRows || opts.spacerRows) {
        // block layout: reset body formatting, then shade headers (text may spill across the empty cells) and thin out the spacers
        requests.push({ repeatCell: { range: { sheetId: id, startRowIndex: 1, endRowIndex: total, startColumnIndex: 0, endColumnIndex: spec.headers.length }, cell: { userEnteredFormat: { backgroundColor: rgb(255, 255, 255), textFormat: { bold: false } } }, fields: "userEnteredFormat.backgroundColor,userEnteredFormat.textFormat.bold" } });
        for (const r of opts.headerRows ?? [])
          requests.push({ repeatCell: { range: { sheetId: id, startRowIndex: r + 1, endRowIndex: r + 2, startColumnIndex: 0, endColumnIndex: spec.headers.length }, cell: { userEnteredFormat: { backgroundColor: rgb(221, 227, 240), textFormat: { bold: true }, wrapStrategy: "OVERFLOW_CELL" } }, fields: "userEnteredFormat.backgroundColor,userEnteredFormat.textFormat.bold,userEnteredFormat.wrapStrategy" } });
      }
      if (spec.rowHeightPx) requests.push({ updateDimensionProperties: { range: { sheetId: id, dimension: "ROWS", startIndex: 0, endIndex: total }, properties: { pixelSize: spec.rowHeightPx }, fields: "pixelSize" } });
      else requests.push({ autoResizeDimensions: { dimensions: { sheetId: id, dimension: "ROWS", startIndex: 0, endIndex: rows.length + 1 } } });
      if (opts.cellNotes) {
        const nc = [...new Set(opts.cellNotes.map((c) => c.col))];
        for (const c of nc) requests.push({ repeatCell: { range: { sheetId: id, startRowIndex: 1, endRowIndex: total, startColumnIndex: c, endColumnIndex: c + 1 }, cell: { note: "" }, fields: "note" } });
        for (const c of opts.cellNotes) requests.push({ updateCells: { range: { sheetId: id, startRowIndex: c.row + 1, endRowIndex: c.row + 2, startColumnIndex: c.col, endColumnIndex: c.col + 1 }, rows: [{ values: [{ note: c.text }] }], fields: "note" } });
      }
      for (const r of opts.spacerRows ?? []) requests.push({ updateDimensionProperties: { range: { sheetId: id, dimension: "ROWS", startIndex: r + 1, endIndex: r + 2 }, properties: { pixelSize: 10 }, fields: "pixelSize" } });
      await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });
    },
    /** For screenshots: Google-rendered PDF of one tab. */
    async exportPdf(spreadsheetId: string, tab: string) {
      const id = await idOf(spreadsheetId, tab);
      const token = await auth.getAccessToken();
      const r = await fetch(`https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=pdf&gid=${id}&portrait=false&fitw=true&gridlines=true&size=a3`, { headers: { Authorization: `Bearer ${token}` } });
      if (!r.ok) throw new Error(`export failed: HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    },
    async deleteTab(spreadsheetId: string, tab: string) {
      const id = await idOf(spreadsheetId, tab);
      if (id != null) await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: [{ deleteSheet: { sheetId: id } }] } });
    },
  };
  return api;
}
