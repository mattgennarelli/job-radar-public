"use client";
import { startTransition, useId, useOptimistic, useRef, useState } from "react";
import { requirements, save } from "@/app/(app)/actions";
import { fitRest, fitTotal } from "@/lib/fit";
import type { Card, Requirement } from "@/lib/matches";
import type { Status } from "@/lib/status";
import { Pills } from "./Pills";

const CHOICES = [["interested", "Interested"], ["applied", "Applied"], ["not_interested", "Not interested"]] as const;
const GROUPS = [["met", "Met"], ["partial", "Partly met"], ["not_met", "Missing"], ["unclear", "Not shown on your resume"]] as const;
const LOAD_FAILED = "Couldn't load the requirements. Check your connection, then close and open this again.";

export function JobRow({ job }: { job: Card }) {
  const panel = useId();
  const [open, setOpen] = useState(false);
  const [reqs, setReqs] = useState<{ loading?: boolean; items?: Requirement[]; error?: string }>({});
  const [status, showStatus] = useOptimistic<Status, Status>(job.status, (_, next) => next);
  const [notes, setNotes] = useState(job.notes);
  const [savedNotes, setSavedNotes] = useState(job.notes);
  // follow the server when it changes (a Sheet sync, another tab)
  if (savedNotes !== job.notes) { setSavedNotes(job.notes); setNotes(job.notes); }
  const [result, setResult] = useState<{ pending?: boolean; saved?: string; error?: string }>({});

  const noteBox = useRef<HTMLTextAreaElement>(null);
  const send = (change: { status?: Status; notes?: string }) => {
    if (result.pending) return;                            // buttons stay focusable while saving (a disabled one would drop keyboard focus)
    if (change.notes != null) noteBox.current?.focus();    // its Save button goes away once saved
    const form = new FormData();
    for (const [k, v] of Object.entries({ postingId: job.id, status: change.status ?? job.status, notes: change.notes ?? job.notes, wasStatus: job.status, wasNotes: job.notes })) form.set(k, v);
    setResult({ pending: true });
    startTransition(async () => {
      if (change.status) showStatus(change.status);
      const r = await save({}, form).catch(() => ({ saved: false, error: "Couldn't save. Check your connection and try again." }));
      setResult(r.error ? { error: r.error } : { saved: change.status ? "Status saved" : "Note saved" });
    });
  };
  const toggle = async () => {
    setOpen(!open);
    if (open || reqs.items || reqs.loading) return;
    setReqs({ loading: true });
    setReqs(await requirements(job.id).catch(() => ({ error: LOAD_FAILED })));
  };
  const total = fitTotal(job.marks), rest = fitRest(job.marks);
  const posted = job.posted ? job.posted[0]!.toUpperCase() + job.posted.slice(1) : "";

  return (
    <article className={`job${status === "not_interested" ? " passed" : ""}`}>
      <h2>{job.title}</h2>
      <p className="meta">
        <strong>{job.company}</strong>{job.location ? `, ${job.location}` : ""}. {job.pay}.{posted ? ` ${posted}.` : ""}
        {job.category ? <span className="flag">{job.category}</span> : null}
        {job.closed ? <span className="flag closed">Closed</span> : null}
        {job.recheck ? <span className="flag">Being checked again</span> : null}
        {job.ids.length > 1 ? <span className="flag" title={`This job was posted ${job.ids.length} times, for example for different offices or on different job sites. They are shown once, and your status and notes apply to all of them.`}>Listed {job.ids.length} times</span> : null}
        {job.notes && !open ? <span className="flag">Has a note</span> : null}
      </p>
      <div className="jobrow">
        <div className="fit">
          <Pills fit={job.marks} />
          <span>{total ? <><b>{job.marks.met} of {total} met</b>{rest ? `, ${rest}` : ""}</> : "No requirements listed"}</span>
          <button type="button" className="link" aria-expanded={open} aria-controls={panel} onClick={() => void toggle()}>
            {open ? "Hide" : "See why"}<span className="sr">: {job.title} at {job.company}</span>
          </button>
        </div>
        <div className="actions">
          <div className="segmented" role="group" aria-label={`Your status for ${job.title} at ${job.company}`}>
            {CHOICES.map(([value, label]) => (
              <button key={value} type="button" aria-pressed={status === value} aria-disabled={result.pending || undefined} title={status === value ? "Press again to set it back to New" : undefined}
                onClick={() => send({ status: status === value ? "new" : value })}>{label}</button>
            ))}
          </div>
          <a className="apply" href={job.url} target="_blank" rel="noreferrer">
            Apply
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M9 2h5v5M14 2 7 9M12 9.5V14H2V4h4.5" /></svg>
            <span className="sr"> to {job.title} at {job.company} (opens in a new tab)</span>
          </a>
        </div>
      </div>
      <p className="saveline" role="status">{result.error ? <span className="problem">{result.error}</span> : result.saved ? <span className="ok">{result.saved}</span> : ""}</p>
      {open ? (
        <div className="why" id={panel}>
          {reqs.loading ? <div role="status"><span className="sr">Loading requirements</span><div className="skeleton" /><div className="skeleton" /></div> : null}
          {reqs.error ? <p className="problem" role="alert">{reqs.error}</p> : null}
          {reqs.items && !reqs.items.length ? <p className="muted">The posting lists no specific requirements.</p> : null}
          {GROUPS.map(([kind, title]) => {
            const items = reqs.items?.filter((r) => r.status === kind) ?? [];
            return items.length ? (
              <section key={kind}>
                <h3 className={kind}>{title}</h3>
                <ul>
                  {items.map((r, i) => (
                    <li key={i}>
                      {r.text}{r.preferred ? <span className="muted"> (preferred, not counted)</span> : null}
                      {r.evidence.map((e, k) => <blockquote key={k}>{e.replace(/^[•\-*]\s*/, "")}</blockquote>)}
                      {r.note && r.status !== "met" ? <p>{r.note}</p> : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null;
          })}
          <form className="note-edit" method="post" onSubmit={(e) => { e.preventDefault(); send({ notes }); }}>
            <label>Your note<textarea ref={noteBox} rows={2} maxLength={5000} value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
            {notes !== job.notes ? <button type="submit" className="primary" aria-disabled={result.pending || undefined}>{result.pending ? "Saving…" : "Save note"}</button> : null}
          </form>
        </div>
      ) : null}
    </article>
  );
}
