/** The four statuses offered everywhere (the Sheet uses the same words). */
export const STATUSES = ["new", "interested", "applied", "not_interested"] as const;
export type Status = (typeof STATUSES)[number];
export const STATUS_LABEL: Record<Status, string> = { new: "New", interested: "Interested", applied: "Applied", not_interested: "Not interested" };
/** Older stored values read the way the Sheet shows them. */
export const toStatus = (s: string): Status => (s === "interviewing" ? "applied" : s === "pass" ? "not_interested" : (STATUSES as readonly string[]).includes(s) ? (s as Status) : "new");
