/**
 * The compact row the dashboard's match list reads (database function web_match_index), turned back into what the shared
 * visibility rule needs. Only required items travel, as a one-letter status; a requirement's text travels only when a rule
 * that reads text could apply to it.
 */
import type { PostingFacts } from "./facts.js";
import type { CheckedReq } from "./verify.js";
import type { VisibleInput } from "./visible.js";
import { languageGate } from "./verify.js";

/**
 * Case-insensitive pattern (valid in both Postgres and JavaScript) for every requirement text that `languageGate` or the
 * dealbreaker rule can act on: languages, work rights, attitude lines, office tools, licences and clearances. It only has to
 * be a superset; a test holds it to the rules.
 */
export const LIST_TEXT_PATTERN = [
  "korean|japanese|mandarin|cantonese|chinese|french|german|spanish|portuguese|italian|dutch|hindi|arabic|russian|polish|turkish|hebrew|swedish|danish|norwegian|finnish|vietnamese|thai|indonesian|hungarian|czech|greek|tagalog|bengali|urdu|farsi|persian|ukrainian|romanian",
  "right to work|authori[sz]|permit|eligib|citizen|resident|visa",
  "excited|passion|enthusias|eager to|self.?starter|motivated|bias (toward|for)|responsibility|ownership|outcome|results|growth mindset|thrive|ambiguity|figur|curious|curiosity|team player|culture|cultural fit|love (to|for|of)|care deeply|scrappy|hungry",
  "microsoft|office|google workspace|g suite|excel|word|powerpoint|power point|outlook",
  "licen[sc]|series ?[0-9]|sie exam|clearance|ts/sci|fluen|native|bilingual",
].join("|");

const STATUS = { m: "met", p: "partial", n: "not_met", u: "unclear" } as const;
type Code = keyof typeof STATUS;
export type ListReq = Code | [Code, string | null, string | null];

export interface ListRow {
  id: string; s?: string; n?: string; /** delivered, epoch seconds */ at: number; pos?: number; /** a link was sent but no location stored */ sent?: boolean; /** link and location were stored at delivery */ stored?: boolean; url?: string; loc?: string; /** graded before the user's latest edit */ rc?: boolean;
  cat?: string; cf?: string; fit?: number; co: string; t: string; posted?: string; seen: number; closed?: boolean;
  f?: Partial<Omit<PostingFacts, "locations">> & { locations?: [string | null, string | null, string | null][] }; r?: ListReq[];
}

export function listRequirements(reqs: ListReq[] | undefined, resumeText: string): CheckedReq[] {
  const full = (reqs ?? []).map((r) => {
    const [code, kind, text] = typeof r === "string" ? [r, null, null] : r;
    return { type: "required", kind: kind ?? "other", status: STATUS[code], text: text ?? "", cited: [], note: "" } as CheckedReq;
  });
  return languageGate(full, resumeText);
}

/** `url` / `link_url` only matter here for rows with no stored link; the list takes the apply link from the page query. */
export function fromListRow(r: ListRow, resumeText: string): VisibleInput {
  const f = r.f ?? {};
  return {
    url: r.url ?? "", location: r.loc ?? null, company: r.co, title: r.t, status: r.s ?? "new", notes: r.n ?? null,
    link_url: r.stored ? "stored" : null, shown_location: r.stored ? "stored" : null,
    posted: r.posted ?? null, last_seen: new Date(r.seen * 1000), score: 0,
    facts: {
      seniority: "unspecified", employment_type: "unknown", yoe_min: null, yoe_max: null, pay_min: null, pay_max: null, pay_period: null, pay_currency: null,
      workplace: "unknown", remote_scope: null, deadline: null, start_date: null, function_tags: [], requirements: [], ...f,
      locations: (f.locations ?? []).map(([city, state, country]) => ({ city, state, country })),
    } as PostingFacts,
    vr: { category: r.cat ?? "Other", category_fit: r.cf as never, fit: r.fit, requirements: listRequirements(r.r, resumeText) },
  };
}
