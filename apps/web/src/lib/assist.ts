/** "Anything else?": the user's own words become Advanced settings. The model only proposes; this code applies the proposal to the form. */
import type { TagLLM } from "@job-radar/core";
import { z } from "zod/v4";
import { NEW_PLACE, placeKeys, type CriteriaForm } from "./criteria-form";

const name = z.string().trim().min(1).max(80);
const Patch = z.object({
  places: z.array(z.object({ place: name, tier: z.enum(["primary", "also"]).optional(), share: z.number().min(0).max(100).optional(), cap: z.boolean().optional() })).max(12).optional(),
  perCompany: z.number().int().min(1).max(10).optional(),
  groups: z.array(z.object({ name, companies: z.array(name).min(1).max(30), max: z.number().int().min(1).max(10) })).max(8).optional(),
  blockCompanies: z.array(name).max(30).optional(),
  blockTitles: z.array(name).max(30).optional(),
  order: z.array(name).max(12).optional(),
  shares: z.record(z.string(), z.number().min(0).max(100)).optional(),
  cannot: z.string().max(300).optional(),
});

export const ASSIST_SYSTEM = `You turn a job seeker's request into settings. Return JSON only, with just the keys the request asks for:
{"places":[{"place":"City, ST","tier":"primary"|"also","share":0-100,"cap":true|false}],"perCompany":1-10,"groups":[{"name":"","companies":[""],"max":1-10}],"blockCompanies":[""],"blockTitles":[""],"order":["category name"],"shares":{"category name":0-100},"cannot":""}
- "tier": "also" for places they would accept but want less. "share": percent of the daily email from that place; "cap": true when they never want more than that.
- "perCompany": most jobs from one company in one email. "groups": several companies that share one limit.
- "blockTitles": words or phrases that must not be in a job title. "blockCompanies": employers never to show.
- "order": the listed category names, most wanted first. "shares": percent of the email per category, totalling 100.
- Use only the category names given. Never add anything the request does not say.
- "blockTitles" reads job titles only, never the description. If the request is about something a posting usually says in its text (how pay works, travel, hours), still add the title words and say in "cannot" that only titles are checked, so some such jobs can still appear.
- "cannot": one short sentence naming anything requested that these settings can't express (pay, levels, work arrangement and new categories are set elsewhere on the same page). Omit when all of it fits.`;

export interface Suggestion { changes: string[]; form: CriteriaForm; cannot?: string }

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const listed = (text: string) => text.split("\n").map((s) => s.trim()).filter(Boolean);

export function applyPatch(form: CriteriaForm, raw: unknown): Suggestion | null {
  const parsed = Patch.safeParse(raw);
  if (!parsed.success) return null;
  const p = parsed.data, f: CriteriaForm = structuredClone(form), changes: string[] = [];
  const names = f.categories.filter((c) => c.enabled && c.name).map((c) => c.name);
  const known = (n: string) => names.find((x) => same(x, n));

  for (const x of p.places ?? []) {
    let key = placeKeys(f.locations).find((k) => same(k, x.place) || same(k.split(",")[0]!, x.place));
    if (!key) {
      f.locations = [...listed(f.locations), x.place].join("\n");
      key = placeKeys(f.locations).at(-1)!;
      changes.push(`Add ${key} to your places`);
      if (f.locationMode === "anywhere") { f.locationMode = "local_or_remote_anywhere"; changes.push("Show jobs in your places, plus remote ones (instead of anywhere)"); }
    }
    const old = f.places[key] ?? NEW_PLACE;
    const next = { tier: x.tier ?? old.tier, share: x.share === undefined ? old.share : String(x.share), cap: x.cap ?? old.cap };
    if (next.tier !== old.tier) changes.push(`${key}: ${next.tier === "also" ? "also open to (ranked a little lower)" : "primary"}`);
    if (next.share !== old.share) changes.push(`${key}: ${next.share}% of the email`);
    if (next.cap !== old.cap) changes.push(`${key}: ${next.cap ? "never more than its share" : "may go over its share"}`);
    f.places[key] = next;
  }
  // a share for some places only: the others split what is left, or the save would be refused
  if (p.places?.some((x) => x.share !== undefined)) {
    const keys = placeKeys(f.locations), has = keys.filter((k) => Number(f.places[k]?.share) > 0), rest = keys.filter((k) => !has.includes(k));
    const left = 100 - has.reduce((a, k) => a + Number(f.places[k]!.share), 0);
    if (rest.length && has.length && left > 0) for (const [i, k] of rest.entries()) {
      const share = String(Math.floor(left / rest.length) + (i < left % rest.length ? 1 : 0));
      f.places[k] = { ...(f.places[k] ?? NEW_PLACE), share };
      changes.push(`${k}: ${share}% of the email (the rest)`);
    }
  }
  if (p.perCompany && String(p.perCompany) !== f.perCompany) { changes.push(`Most from one company in one email: ${f.perCompany} → ${p.perCompany}`); f.perCompany = String(p.perCompany); }
  for (const g of p.groups ?? []) {
    const group = { name: g.name, companies: g.companies.join(", "), max: String(g.max) };
    const i = f.groups.findIndex((x) => same(x.name, g.name));
    if (i >= 0) f.groups[i] = group; else f.groups.push(group);
    changes.push(`At most ${g.max} in one email from ${g.name} (${group.companies})`);
  }
  const add = (key: "blockedCompanies" | "blockedTitles", items: string[] | undefined, say: (s: string) => string) => {
    const have = listed(f[key]);
    for (const item of items ?? []) if (!have.some((x) => same(x, item))) { have.push(item); changes.push(say(item)); }
    f[key] = have.join("\n");
  };
  add("blockedCompanies", p.blockCompanies, (s) => `Never show jobs from ${s}`);
  add("blockedTitles", p.blockTitles, (s) => `Leave out job titles with “${s}”`);
  const order = [...new Set((p.order ?? []).map(known).filter((n): n is string => !!n))];
  if (order.length) { f.priority = [...order, ...names.filter((n) => !order.includes(n))]; changes.push(`Categories in this order: ${f.priority.join(", ")}`); }
  const shares = Object.entries(p.shares ?? {}).flatMap(([k, v]) => (known(k) ? [[known(k)!, String(v)] as const] : []));
  if (shares.length) { f.shares = Object.fromEntries(shares); changes.push(`Email shares: ${shares.map(([k, v]) => `${k} ${v}%`).join(", ")}`); }
  return { changes, form: f, ...(p.cannot ? { cannot: p.cannot } : {}) };
}

export async function suggest(llm: TagLLM, form: CriteriaForm, text: string): Promise<Suggestion | null> {
  const context = `Categories: ${form.categories.filter((c) => c.enabled && c.name).map((c) => c.name).join(" | ") || "none"}\nPlaces listed: ${placeKeys(form.locations).join(" | ") || "none"}\nMost per company now: ${form.perCompany}`;
  const out = await llm(ASSIST_SYSTEM, `${context}\n\nRequest:\n${text}`);
  try { return applyPatch(form, JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1))); } catch { return null; }
}
