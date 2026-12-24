"use client";
import { startTransition, useActionState, useEffect, useRef, useState } from "react";
import { save } from "@/app/(app)/criteria/actions";
import { EMPLOYMENT, LEVELS, LOCATION_MODES, readPlaces, WORKPLACES, type CriteriaForm, type Field } from "@/lib/criteria-form";
import type { SaveCriteriaState } from "@/lib/save-criteria";
import { useUnsaved } from "./useUnsaved";

export function CriteriaEditor({ version, start }: { version: number; start: CriteriaForm }) {
  const [f, setF] = useState(start);
  const [state, action, saving] = useActionState<SaveCriteriaState, FormData>(save, {});
  // tags the user takes off on the review step, as "category\ntag"
  const [removed, setRemoved] = useState<string[]>([]);
  const [cancelled, setCancelled] = useState<SaveCriteriaState | null>(null);      // the step the user backed out of
  const [sent, setSent] = useState(JSON.stringify(start));
  const [savedForm, setSavedForm] = useState(JSON.stringify(start));
  const [seen, setSeen] = useState(state);
  if (seen !== state) { setSeen(state); if (state.saved) setSavedForm(sent); }
  const live = cancelled === state ? {} as SaveCriteriaState : state;
  const dirty = JSON.stringify(f) !== savedForm;
  useUnsaved(dirty);
  const form = useRef<HTMLFormElement>(null);
  const review = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state.error && state.field) {
      const at = form.current?.querySelector<HTMLElement>(`[data-field="${state.field}"]`);
      at?.scrollIntoView({ block: "center" });
      at?.querySelector<HTMLElement>("input, select, textarea, button")?.focus({ preventScroll: true });
    } else if (state.review || state.confirm) { review.current?.scrollIntoView({ block: "center" }); review.current?.focus({ preventScroll: true }); }
  }, [state]);

  const approved = live.review?.map((r) => ({ name: r.name, description: r.description, tags: r.tags.map((t) => t.tag).filter((t) => !removed.includes(`${r.name}\n${t}`)) }));
  const added = f.categories.length - start.categories.length;
  const bad = (field: Field) => (live.field === field && live.error ? <p className="problem" role="alert">{live.error}</p> : null);
  const invalid = (field: Field) => (live.field === field && live.error ? true : undefined);
  const checks = (title: string, key: "workplace" | "employment" | "levels", options: readonly (readonly [string, string])[]) => (
    <fieldset className="section" data-field={key}>
      <legend>{title}</legend>
      <div className="choices">
        {options.map(([value, label]) => (
          <label className="check" key={value}>
            <input type="checkbox" aria-invalid={invalid(key)} checked={f[key].includes(value)} onChange={(e) => setF({ ...f, [key]: e.target.checked ? [...f[key], value] : f[key].filter((v) => v !== value) })} />{label}
          </label>
        ))}
      </div>
      {bad(key)}
    </fieldset>
  );
  const category = (i: number, change: Partial<CriteriaForm["categories"][number]>) => setF({ ...f, categories: f.categories.map((c, j) => (j === i ? { ...c, ...change } : c)) });
  const places = readPlaces(f.locations);
  return (
    <form ref={form} method="post" className="stack" noValidate onSubmit={(e) => {
      e.preventDefault();
      if (saving || approved?.some((r) => !r.tags.length)) return;
      const data = new FormData(e.currentTarget, (e.nativeEvent as SubmitEvent).submitter);
      setSent(JSON.stringify(f));
      startTransition(() => action(data));
    }}>
      <fieldset className="section" data-field="categories">
        <legend>Kinds of work</legend>
        <p className="muted">At least one. Describe each in your own words, including what you don&apos;t want.</p>
        {f.categories.map((c, i) => {
          const isNew = i >= start.categories.length;
          return (
            <div className="card" key={i}>
              {isNew ? <label>Name of the new category<input value={c.name} aria-invalid={invalid("categories")} onChange={(e) => category(i, { name: e.target.value })} /></label> : <label className="check"><input type="checkbox" checked={c.enabled} onChange={(e) => category(i, { enabled: e.target.checked })} /><strong>{c.name}</strong></label>}
              <label>What counts, and what doesn&apos;t<textarea rows={2} value={c.description} aria-invalid={invalid("categories")} onChange={(e) => category(i, { description: e.target.value })} /></label>
            </div>
          );
        })}
        <div className="row">
          <button type="button" onClick={() => setF({ ...f, categories: [...f.categories, { name: "", description: "", enabled: true }] })}>Add a category</button>
          {added > 0 ? <button type="button" className="link" onClick={() => setF({ ...f, categories: f.categories.slice(0, -1) })}>Discard the new one</button> : null}
        </div>
        {bad("categories")}
      </fieldset>
      <fieldset className="section" data-field="locations">
        <legend>Where</legend>
        <label>Which jobs by location<select value={f.locationMode} onChange={(e) => setF({ ...f, locationMode: e.target.value })}>{LOCATION_MODES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        <label>My places, one per line, like Chicago, IL<textarea rows={3} value={f.locations} aria-invalid={invalid("locations")} onChange={(e) => setF({ ...f, locations: e.target.value })} /></label>
        {places.length ? <p className="muted">Read as: {places.join("; ")}</p> : null}
        {bad("locations")}
      </fieldset>
      {checks("Workplace", "workplace", WORKPLACES)}
      <fieldset className="section">
        <legend>Pay and experience</legend>
        <div data-field="payFloor"><label>Lowest yearly pay (leave empty for no minimum)<input inputMode="numeric" value={f.payFloor} aria-invalid={invalid("payFloor")} onChange={(e) => setF({ ...f, payFloor: e.target.value })} /></label>{bad("payFloor")}</div>
        <div data-field="maxYoe"><label>Most years of experience a job may ask for (leave empty for no limit)<input inputMode="decimal" value={f.maxYoe} aria-invalid={invalid("maxYoe")} onChange={(e) => setF({ ...f, maxYoe: e.target.value })} /></label>{bad("maxYoe")}</div>
      </fieldset>
      {checks("Employment type", "employment", EMPLOYMENT)}
      {checks("Job levels to show", "levels", LEVELS)}
      <input type="hidden" name="form" value={JSON.stringify(f)} />
      <input type="hidden" name="version" value={version} />
      {approved ? <input type="hidden" name="tags" value={JSON.stringify(approved)} /> : null}
      {live.review ? (
        <div className="panel stack" ref={review} tabIndex={-1}>
          <h2>Check what will be searched for</h2>
          {live.review.map((r) => (
            <fieldset className="card" key={r.name}>
              <legend>{r.name}</legend>
              {r.tags.map((t) => {
                const key = `${r.name}\n${t.tag}`;
                return <label className="check" key={t.tag}><input type="checkbox" checked={!removed.includes(key)} onChange={(e) => setRemoved(e.target.checked ? removed.filter((k) => k !== key) : [...removed, key])} />{t.tag.replaceAll("_", " ")} <span className="muted">({t.n.toLocaleString("en-US")} open postings)</span></label>;
              })}
            </fieldset>
          ))}
          <p>Untick anything that isn&apos;t the work you mean. Nothing is saved yet.{live.confirm ? ` Saving also checks the ${live.confirm.open} open jobs on your list again; you can make one change like this per day.` : ""}</p>
          <p className="row">
            <button type="submit" className="primary" name="confirmed" value="yes" aria-disabled={saving || approved!.some((r) => !r.tags.length) || undefined}>{saving ? "Saving…" : "Use these and save"}</button>
            <button type="button" onClick={() => setCancelled(state)}>Cancel</button>
          </p>
        </div>
      ) : live.confirm ? (
        <div className="panel" ref={review} tabIndex={-1}>
          <p>This changes your categories. The {live.confirm.open} open jobs on your list stay there, marked &quot;being checked again&quot;, until that is done (up to {live.confirm.perDay} a day). You can make one change like this per day.</p>
          <p className="row">
            <button type="submit" className="primary" name="confirmed" value="yes" aria-disabled={saving || undefined}>{saving ? "Saving…" : "Save and check again"}</button>
            <button type="button" onClick={() => setCancelled(state)}>Cancel</button>
          </p>
        </div>
      ) : null}
      <div className="savebar">
        {live.review || live.confirm ? null : <button type="submit" className="primary" aria-disabled={saving || undefined}>{saving ? "Saving…" : "Save criteria"}</button>}
        {live.error ? <p className="problem" role="alert">{live.field ? "Not saved. Fix the marked field." : live.error}</p>
          : dirty ? <p className="muted">Unsaved changes</p>
          : live.saved ? <p className="ok" role="status">Saved</p> : <p className="muted">No changes</p>}
      </div>
    </form>
  );
}
