import { matchLabel } from "./digestItem.js";

export interface DigestItem {
  postingId: string; url: string; company: string; title: string;
  /** "Chicago" / "Chicago + 13 other offices" / "Remote" */
  office: string;
  /** "$150K–$200K" or "pay not listed" */
  pay: string;
  /** "posted 3d ago" / "apply by Nov 20" fragments (either may be empty) */
  posted?: string; deadline?: string;
  /** set when the link is an aggregator page we couldn't resolve to the employer's own posting */
  via?: string;
  /** exactly one sentence */
  summary: string;
  required: { total: number; met: number; partial?: number; missing: string[] };
  /** "snippet": source gave only a short excerpt; "none_listed": full text read, no requirements listed */
  limited: "snippet" | "none_listed" | null;
  /** talent-pool posting, not a specific role: shown as "General application" */
  general?: boolean;
  /** graded before the user's latest profile / category edit; a new check is pending */
  recheck?: boolean;
  label?: "new" | "still_open";
  /** near-identical roles at the same company, folded into this entry */
  similar?: { title: string; url: string }[];
}
export interface SearchSummary { lines: string[] }
export interface DigestInput {
  userEmail: string; dateLabel: string; items: DigestItem[]; summary: SearchSummary | null; firstDigest: boolean; /** omitted for trusted recipients: no unsubscribe line and no privacy note */ unsubscribeUrl?: string; /** full privacy page; the short note below is always shown */ privacyUrl?: string;
  /** matches shown before whose posting has closed since the last digest */ closedSince?: number;
  /** the user's tracker Sheet (users with a sheet_id only): the footer links to it; without one the footer says nothing about a tracker */ sheetUrl?: string;
  /** one line under the header (e.g. the day's checking didn't run) */ notice?: string;
  /** who to reply to for criteria changes, e.g. the operator's name */ contactName?: string;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** Every href in a digest must be a postings.url value. Throws otherwise — the model never produces links. */
export function assertUrlsFromPostings(items: { url: string; similar?: { url: string }[] }[], allowed: ReadonlySet<string>): void {
  for (const it of items) for (const u of [it.url, ...(it.similar ?? []).map((s) => s.url)]) if (!allowed.has(u)) throw new Error(`URL not from postings.url: ${u}`);
}

/** Line 4 body, without the Apply link: "✅ meets 4 of 6 required · Missing: 3+ yrs experience, Excel modeling (partly)". */
export function requirementsLine(it: DigestItem): string {
  return `${requirementsText(it)}${it.recheck ? " · being re-checked" : ""}`;
}

function requirementsText(it: DigestItem): string {
  if (it.general) return "General application";
  if (it.limited === "snippet") return "Full posting not available — open the link to see the requirements";
  if (it.limited === "none_listed" || it.required.total === 0) return "The posting lists no specific requirements";
  const r = it.required;
  return `${matchLabel({ total: r.total, met: r.met, partial: r.partial ?? 0 })}${r.missing.length ? ` · Missing: ${r.missing.join(", ")}` : ""}`;
}

const metaLine = (it: DigestItem) => [it.office, it.pay, it.posted, it.deadline].filter(Boolean).join(" · ");

export function renderDigest(d: DigestInput): { subject: string; html: string; text: string } {
  const nNew = d.items.filter((i) => i.label !== "still_open").length;
  const nOpen = d.items.length - nNew;
  const subject = nNew === 0 ? `Job Radar — ${d.dateLabel} — No new matches today${nOpen ? `, ${nOpen} still open` : ""}` : `Job Radar — ${d.dateLabel} — ${nNew} ${d.firstDigest ? "to start" : "new"}${nOpen ? `, ${nOpen} still open` : ""}`;
  const firstOpenIdx = d.items.findIndex((i) => i.label === "still_open");
  const sectionHtml = (idx: number) => (idx === firstOpenIdx && firstOpenIdx >= 0 ? `<h3 style="margin:22px 0 0;color:#555;font-size:15px">Still open</h3>` : idx === 0 && nNew > 0 ? `<h3 style="margin:14px 0 0;color:#555;font-size:15px">New for you</h3>` : "");
  // "Also: <Title>, +N more": the first similar role by name (linked); the rest as a count linked to the next one
  const alsoHtml = (it: DigestItem) => {
    const s = it.similar ?? [];
    if (!s.length) return "";
    const more = s.length > 1 ? `, <a href="${esc(s[1]!.url)}">+${s.length - 1} more</a>` : "";
    return ` <span style="color:#666;font-size:13px">· Also: <a href="${esc(s[0]!.url)}">${esc(s[0]!.title)}</a>${more}</span>`;
  };
  const alsoText = (it: DigestItem) => {
    const s = it.similar ?? [];
    return s.length ? ` · Also: ${s[0]!.title} ${s[0]!.url}${s.length > 1 ? `, +${s.length - 1} more ${s.slice(1).map((x) => x.url).join(" ")}` : ""}` : "";
  };

  const block = (it: DigestItem, idx: number) => `${sectionHtml(idx)}<div style="border-top:1px solid #e2e2e6;padding:11px 0;line-height:1.4">
<div><b>${esc(it.company)} — ${esc(it.title)}</b>${it.label === "still_open" ? ` <span style="background:#eef;border-radius:4px;padding:1px 6px;font-size:12px">Still open</span>` : ""}</div>
<div style="color:#555">${esc(metaLine(it))}</div>
<div>${esc(it.summary)}</div>
<div>${esc(requirementsLine(it))} &nbsp;<a href="${esc(it.url)}" style="background:#111;color:#fff;padding:3px 10px;border-radius:5px;text-decoration:none;font-size:13px">Apply${it.via ? ` (via ${esc(it.via)})` : ""}</a>${alsoHtml(it)}</div>
</div>`;

  const html = `<!doctype html><html><body style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:640px;margin:0 auto;padding:16px;color:#111">
<h2 style="margin-bottom:8px">Today's search — ${esc(d.dateLabel)}</h2>
${d.notice ? `<p style="color:#8a5a00;background:#fff6e0;padding:8px 10px;border-radius:5px">${esc(d.notice)}</p>` : ""}
${nNew === 0 ? `<p style="font-size:16px"><b>No new matches today.</b>${nOpen ? " These earlier matches are still open:" : ""}</p>` : ""}
${d.items.map(block).join("\n")}
${d.closedSince ? `<p style="color:#666">${d.closedSince} job${d.closedSince > 1 ? "s" : ""} from earlier digests closed since yesterday.</p>` : ""}
${d.sheetUrl ? `<p style="font-size:14px"><a href="${esc(d.sheetUrl)}">Open your tracker →</a></p>` : ""}
${d.unsubscribeUrl ? `<p style="color:#888;font-size:12px">${esc(PRIVACY_NOTE)}${d.privacyUrl ? ` <a href="${esc(d.privacyUrl)}">Privacy</a>` : ""}</p>
<p style="color:#888;font-size:12px"><a href="${esc(d.unsubscribeUrl)}">Unsubscribe</a> — one click, no login.</p>` : ""}</body></html>`;

  const text = [
    `Today's search — ${d.dateLabel}`, "",
    ...(d.notice ? [d.notice, ""] : []),
    ...(nNew === 0 ? [`No new matches today.${nOpen ? " These earlier matches are still open:" : ""}`, ""] : []),
    ...d.items.flatMap((it, idx) => [
      ...(it.label === "still_open" && idx === firstOpenIdx ? ["--- STILL OPEN ---", ""] : idx === 0 && nNew > 0 ? ["--- NEW FOR YOU ---", ""] : []),
      `${it.company} — ${it.title}${it.label === "still_open" ? " [Still open]" : ""}`,
      metaLine(it),
      it.summary,
      `${requirementsLine(it)} · Apply${it.via ? ` (via ${it.via})` : ""}: ${it.url}${alsoText(it)}`,
      "",
    ]),
    ...(d.closedSince ? [`${d.closedSince} job(s) from earlier digests closed since yesterday.`, ""] : []),
    ...(d.sheetUrl ? [`Open your tracker → ${d.sheetUrl}`] : []),
    ...(d.unsubscribeUrl ? [PRIVACY_NOTE + (d.privacyUrl ? ` Privacy: ${d.privacyUrl}` : ""), `Unsubscribe: ${d.unsubscribeUrl} (one click, no login)`] : []),
  ].join("\n");
  return { subject, html, text };
}

/** Short privacy note shown in every digest (the full page is the `privacy` function). Keep it true: change it whenever what we store or who processes it changes. */
export const PRIVACY_NOTE = "Job Radar keeps your resume, job preferences and match history to run this service. Your resume text and the job postings are processed by Anthropic's API to check fit; nothing is sold or shared for ads. Reply to this email and everything is deleted.";
