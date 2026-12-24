"use client";
import { datedRoles, isWork, parseRoleDate, totalYears } from "@job-radar/core/src/experience.js";
import { startTransition, useActionState, useEffect, useRef, useState } from "react";
import { readResume, saveProfile, type ReadState, type SaveProfileState } from "@/app/(app)/profile/actions";
import type { Draft } from "@/lib/profile-form";
import { useUnsaved } from "./useUnsaved";

interface Props { saved: { draft: Draft; resumeText: string; years: number } | null; credits: { reason: string; years: number }[]; excluded: string[] }

const submit = (action: (f: FormData) => void) => (e: React.FormEvent<HTMLFormElement>) => {
  e.preventDefault();                                  // keep what the user typed: React resets forms submitted through `action`
  const data = new FormData(e.currentTarget, (e.nativeEvent as SubmitEvent).submitter);
  startTransition(() => action(data));
};

export function ProfileEditor({ saved, credits, excluded }: Props) {
  const [read, readAction, reading] = useActionState<ReadState, FormData>(readResume, {});
  return (
    <>
      <form method="post" onSubmit={(e) => (reading ? e.preventDefault() : submit(readAction)(e))} className="stack panel">
        <h2>{saved ? "Replace your resume" : "Upload or paste it"}</h2>
        <label>Upload a PDF, DOCX or TXT file (4 MB max)<input type="file" name="file" accept=".pdf,.docx,.txt" /></label>
        <label>Or paste the text<textarea name="pasted" rows={5} /></label>
        <div><button type="submit" className="primary" aria-disabled={reading || undefined}>{reading ? "Reading your resume…" : "Read resume"}</button></div>
        {read.error ? <p className="problem" role="alert">{read.error}</p> : null}
      </form>
      {read.draft ? <Review key={read.resumeText} fresh start={read.draft} resumeText={read.resumeText ?? ""} path={read.path ?? ""} notice={read.notice ?? "Check this against your resume. Nothing is saved until you press Save."} credits={credits} excluded={excluded} />
        : saved ? <Review start={saved.draft} fromText={saved.years} resumeText="" path="" notice="What we have on file." credits={credits} excluded={excluded} />
        : <p className="muted">No profile yet. Add your resume above. You check what was read before anything is saved.</p>}
    </>
  );
}

const month = (d: Date) => d.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

function Review({ start, fromText, resumeText, path, notice, credits, excluded, fresh }: { start: Draft; fromText?: number; resumeText: string; path: string; notice: string; fresh?: boolean } & Omit<Props, "saved">) {
  const [d, setD] = useState(start);
  const [state, action, saving] = useActionState<SaveProfileState, FormData>(saveProfile, {});
  const [cancelled, setCancelled] = useState<SaveProfileState | null>(null);
  const [sent, setSent] = useState("");
  const [savedDraft, setSavedDraft] = useState(fresh ? "" : JSON.stringify(start));      // a freshly read resume is unsaved
  const [seen, setSeen] = useState(state);
  if (seen !== state) { setSeen(state); if (state.saved) setSavedDraft(sent); }
  const live = cancelled === state ? {} as SaveProfileState : state;
  const dirty = JSON.stringify(d) !== savedDraft;
  useUnsaved(dirty);
  const top = useRef<HTMLFormElement>(null);
  const ask = useRef<HTMLDivElement>(null);
  useEffect(() => { if (fresh) { top.current?.scrollIntoView(); top.current?.focus({ preventScroll: true }); } }, [fresh]);
  useEffect(() => { if (state.confirm) { ask.current?.scrollIntoView({ block: "center" }); ask.current?.focus({ preventScroll: true }); } }, [state]);
  const [undo, setUndo] = useState<{ label: string; restore: (x: Draft) => Draft } | null>(null);
  const remove = <K extends "roles" | "education">(key: K, i: number, label: string) => {
    const item = d[key][i]!;
    setD({ ...d, [key]: d[key].filter((_, j) => j !== i) });
    setUndo({ label, restore: (x) => ({ ...x, [key]: [...x[key].slice(0, i), item, ...x[key].slice(i)] }) });
  };
  const parsed = { experience: d.roles, yoe_credits: credits, yoe_exclude: excluded };
  const total = totalYears(datedRoles(parsed), credits);
  // with no dated role at all, matching reads the resume text instead (the same rule as the pipeline)
  const usingText = fromText != null && !d.roles.some((r) => parseRoleDate(r.start, "start"));
  const role = <K extends keyof Draft["roles"][number]>(i: number, k: K, v: Draft["roles"][number][K]) => setD({ ...d, roles: d.roles.map((r, j) => (j === i ? { ...r, [k]: v } : r)) });
  return (
    <form ref={top} tabIndex={-1} method="post" className="stack" onSubmit={(e) => { if (saving) return void e.preventDefault(); setSent(JSON.stringify(d)); submit(action)(e); }}>
      <h2 style={{ marginTop: "var(--s4)" }}>{fresh ? "Check what was read" : "Your profile"}</h2>
      <p className="muted">{notice}</p>
      <label>Name<input value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} /></label>
      <label>Summary<textarea rows={2} value={d.summary} onChange={(e) => setD({ ...d, summary: e.target.value })} /></label>
      <h3>Experience</h3>
      {usingText ? <p><strong>{fromText} years</strong> of experience is used for matching, read from your resume text. Add your roles with dates to set it here.</p>
        : <p><strong>{total} years</strong> of experience is used for matching (jobs and internships; overlapping roles count once{credits.length ? `, plus ${credits.map((c) => `${c.years} for ${c.reason}`).join(", ")}` : ""}).</p>}
      {d.roles.map((r, i) => {
        const counted = datedRoles({ ...parsed, experience: [r] })[0];
        const unread = (r.start && !parseRoleDate(r.start, "start")) || (r.end && !parseRoleDate(r.end, "end"));
        return (
          <fieldset className="card" key={i}>
              <legend className="sr">Role {i + 1}: {r.title || "untitled"}</legend>
            <div className="row">
              <label>Title<input value={r.title} onChange={(e) => role(i, "title", e.target.value)} /></label>
              <label>Employer<input value={r.employer} onChange={(e) => role(i, "employer", e.target.value)} /></label>
              <label>Start<input value={r.start} placeholder="Jan 2024" onChange={(e) => role(i, "start", e.target.value)} /></label>
              <label>End<input value={r.end} placeholder="Present" onChange={(e) => role(i, "end", e.target.value)} /></label>
              <label>Type<select value={r.kind} onChange={(e) => role(i, "kind", e.target.value as Draft["roles"][number]["kind"])}><option value="work">Job</option><option value="internship">Internship</option><option value="other">Project or activity</option></select></label>
              <button type="button" className="link" onClick={() => remove("roles", i, r.title || "the role")}>Remove<span className="sr"> role {i + 1}</span></button>
            </div>
            <p className="muted">{!isWork(r) ? "Not counted: projects and activities aren't work experience." : counted ? `Counted: ${month(counted.start)} to ${month(new Date(counted.end.getTime() - 864e5))}` : unread ? "Not counted: write dates like Jan 2024 or Present." : r.start && r.end ? "Not counted: excluded from your experience, or the dates are out of order." : "Not counted: needs a start and end date."}</p>
          </fieldset>
        );
      })}
      <div><button type="button" onClick={() => setD({ ...d, roles: [...d.roles, { title: "", employer: "", start: "", end: "", note: "", kind: "work" }] })}>Add a role</button></div>
      <h3>Education</h3>
      {d.education.map((ed, i) => (
        <div className="row card" key={i}>
          {(["school", "degree", "field", "year"] as const).map((k) => <label key={k}>{k[0]!.toUpperCase() + k.slice(1)}<input value={ed[k]} onChange={(e) => setD({ ...d, education: d.education.map((x, j) => (j === i ? { ...x, [k]: e.target.value } : x)) })} /></label>)}
          <button type="button" className="link" onClick={() => remove("education", i, ed.school || "the entry")}>Remove<span className="sr"> education {i + 1}</span></button>
        </div>
      ))}
      <div><button type="button" onClick={() => setD({ ...d, education: [...d.education, { school: "", degree: "", field: "", year: "" }] })}>Add education</button></div>
      <label>Skills (comma separated)<textarea rows={3} value={d.skills.join(", ")} onChange={(e) => setD({ ...d, skills: e.target.value.split(",").map((s) => s.replace(/^\s+/, "")) })} /></label>
      <label>Certifications (one per line)<textarea rows={2} value={d.certifications.map((c) => c.name).join("\n")} onChange={(e) => setD({ ...d, certifications: e.target.value.split("\n").map((name) => ({ name, status: d.certifications.find((c) => c.name === name)?.status ?? "" })) })} /></label>
      <input type="hidden" name="draft" value={JSON.stringify(d)} />
      <input type="hidden" name="resumeText" value={resumeText} />
      <input type="hidden" name="path" value={path} />
      {live.confirm ? (
        <div className="panel" ref={ask} tabIndex={-1}>
          <p>This change means your jobs are checked against your resume again. The {live.confirm.open} open jobs on your list stay there, marked &quot;being checked again&quot;, until that is done (up to {live.confirm.perDay} a day). You can make one change like this per day.</p>
          <p className="row">
            <button type="submit" className="primary" name="confirmed" value="yes" aria-disabled={saving || undefined}>{saving ? "Saving…" : "Save and check again"}</button>
            <button type="button" onClick={() => setCancelled(state)}>Cancel</button>
          </p>
        </div>
      ) : null}
      <div className="savebar">
        {live.confirm ? null : <button type="submit" className="primary" aria-disabled={saving || undefined}>{saving ? "Saving…" : "Save profile"}</button>}
        {undo ? <p className="muted" role="status">Removed {undo.label}. <button type="button" className="link" onClick={() => { setD(undo.restore(d)); setUndo(null); }}>Undo</button></p> : null}
        {live.error ? <p className="problem" role="alert">{live.error}</p> : dirty ? <p className="muted">Unsaved changes</p> : live.saved ? <p className="ok" role="status">Saved</p> : <p className="muted">No changes</p>}
      </div>
    </form>
  );
}
