import { z } from "zod/v4";
import { STATUSES } from "./status";

const notes = z.string().max(6000).transform((s) => s.replace(/\r\n?/g, "\n").trim()).pipe(z.string().max(5000));
export const TrackInput = z.object({
  postingId: z.string().min(1).max(300),
  status: z.enum(STATUSES),
  notes,
  /** what the form showed: only fields the user actually changed are written */
  wasStatus: z.enum(STATUSES),
  wasNotes: notes,
});
