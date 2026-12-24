import { z } from "zod";
import type { CriteriaConfig } from "./criteria.js";

/** A metro area: the main city (under any of its names) plus the other cities people mean when they say it. Data lives in data/metros.yaml; nothing here is user-specific. */
export const Metro = z.object({
  name: z.string(),
  anchors: z.array(z.string()).min(1),
  /** state(s) the anchor city can carry in a user's criteria */
  states: z.array(z.string()).min(1),
  /** state of the plain-string cities below */
  state: z.string().optional(),
  cities: z.array(z.union([z.string(), z.object({ city: z.string(), state: z.string() })])),
});
export type Metro = z.infer<typeof Metro>;
export const Metros = z.object({ metros: z.array(Metro) });

const norm = (s: string) => s.trim().toLowerCase();

/** The cities (with state) that a geo naming `city` (and optionally `state`) also covers; empty when the city is not a metro anchor. */
export function metroCities(city: string | undefined, state: string | undefined, metros: Metro[]): { city: string; state: string }[] {
  if (!city) return [];
  const out: { city: string; state: string }[] = [];
  for (const m of metros) {
    if (!m.anchors.some((a) => norm(a) === norm(city))) continue;
    if (state && !m.states.some((s) => norm(s) === norm(state))) continue;
    for (const a of m.anchors) if (norm(a) !== norm(city)) out.push({ city: a, state: m.state ?? m.states[0]! });       // the main city's other names
    for (const c of m.cities) out.push(typeof c === "string" ? { city: c, state: m.state ?? m.states[0]! } : c);
  }
  return out;
}

/**
 * A user's city includes its metro: every hard.locations entry and every location weight naming an anchor city also gets one entry per metro city
 * (same weight / same rules). Locations the user EXCLUDES are left alone. Entries already present are not repeated.
 */
export function expandMetros<T extends Pick<CriteriaConfig, "hard" | "rank"> & { output?: CriteriaConfig["output"] }>(crit: T, metros: Metro[]): T {
  if (!metros.length) return crit;
  const key = (g: { city?: string; state?: string }) => `${norm(g.city ?? "")}|${norm(g.state ?? "")}`;
  const locs = [...crit.hard.locations], seen = new Set(locs.map(key));
  for (const g of crit.hard.locations) for (const c of metroCities(g.city, g.state, metros)) if (!seen.has(key(c))) { seen.add(key(c)); locs.push({ city: c.city, state: c.state } as never); }
  const lw = crit.rank.location_weights ? [...crit.rank.location_weights] : undefined;
  if (lw) {
    const wseen = new Set(lw.map((w) => `${key(w.match)}|${w.weight}`));
    for (const w of crit.rank.location_weights!) {
      if (w.match.remote || !w.match.city) continue;
      for (const c of metroCities(w.match.city, w.match.state, metros)) {
        const k = `${key(c)}|${w.weight}`;
        if (!wseen.has(k)) { wseen.add(k); lw.push({ ...w, match: { ...w.match, city: c.city, state: c.state } }); }
      }
    }
  }
  const output = crit.output && { ...crit.output, location_shares: (crit.output.location_shares ?? []).map((s) => ({ ...s, locations: [...s.locations, ...s.locations.flatMap((g) => metroCities(g.city, g.state, metros))] })) };
  return { ...crit, hard: { ...crit.hard, locations: locs }, rank: { ...crit.rank, location_weights: lw }, ...(output ? { output } : {}) };
}
