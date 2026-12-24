import { z } from "zod/v4";

export const SENIORITY = [
  "intern", "entry", "analyst", "associate", "senior_associate", "senior_ic", "staff_principal_ic",
  "manager", "vp", "director", "md_partner", "unknown",
] as const;
export const Seniority = z.enum(SENIORITY);
export type Seniority = z.infer<typeof Seniority>;

export const EmploymentType = z.enum(["full_time", "internship", "contract", "part_time", "unknown"]);
export const Workplace = z.enum(["onsite", "hybrid", "remote", "unknown"]);

export const Location = z.object({
  city: z.string().nullable(),
  state: z.string().nullable(),
  country: z.string().nullable(),
});
export type Location = z.infer<typeof Location>;

export const Requirement = z.object({
  text: z.string().min(1),
  type: z.enum(["required", "preferred"]),
  // an unrecognised kind from the model is "other" rather than a failed posting
  kind: z.preprocess((k) => (typeof k === "string" && ["degree", "yoe", "cert", "skill", "tool", "license", "soft"].includes(k) ? k : "other"), z.enum(["degree", "yoe", "cert", "skill", "tool", "license", "soft", "other"])),
});

/** Only what the posting states; unknown -> null / "unknown". Never infer. */
export const PostingFacts = z.object({
  seniority: Seniority,
  employment_type: EmploymentType,
  yoe_min: z.number().nullable(),
  yoe_max: z.number().nullable(),
  pay_min: z.number().nullable(),
  pay_max: z.number().nullable(),
  pay_period: z.enum(["year", "hour"]).nullable(),
  /** ISO 4217 code of the stated pay, null if the posting does not state it. Absent on rows extracted before this field existed. */
  pay_currency: z.string().nullable(),
  locations: z.array(Location),
  workplace: Workplace,
  remote_scope: z.enum(["anywhere", "country", "region", "tied_to_location"]).nullable(),
  /** Application deadline (ISO date) only if the posting states one. Absent on rows extracted before this field existed. */
  deadline: z.string().nullable(),
  start_date: z.object({ text: z.string(), earliest: z.string().nullable() }).nullable(),
  function_tags: z.array(z.string()),
  requirements: z.array(Requirement),
});
export type PostingFacts = z.infer<typeof PostingFacts>;
