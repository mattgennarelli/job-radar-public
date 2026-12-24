/** Required items by verdict, the same set the "X of Y met" line counts. */
export interface Fit { met: number; partial: number; not_met: number; unclear: number }
export const FIT_KINDS = [["met", "met"], ["partial", "partly"], ["not_met", "missing"], ["unclear", "not shown"]] as const;
export const fitTotal = (f: Fit) => f.met + f.partial + f.not_met + f.unclear;
/** "1 partly, 1 not shown": everything that isn't met. */
export const fitRest = (f: Fit) => FIT_KINDS.slice(1).filter(([k]) => f[k]).map(([k, word]) => `${f[k]} ${word}`).join(", ");
