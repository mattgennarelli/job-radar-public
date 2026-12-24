"use client";
import { startTransition, useActionState, useEffect, useRef, useState } from "react";
import { save } from "@/app/(app)/criteria/actions";
import { EMPLOYMENT, LEVELS, LOCATION_MODES, readPlaces, WORKPLACES, type CriteriaForm, type Field } from "@/lib/criteria-form";
import type { SaveCriteriaState } from "@/lib/save-criteria";
import { AdvancedCriteria } from "./AdvancedCriteria";
import { useUnsaved } from "./useUnsaved";

const LOCATION_HELP: Record<string, string> = {
  local_only: "Only jobs in your places. Remote jobs that can be done from anywhere are left out.",
  local_or_remote_anywhere: "Jobs in your places, plus remote jobs open to anywhere or to the whole country.",
  anywhere: "Jobs anywhere in the US, and remote jobs open to any country.",
};

export function CriteriaEditor({ version, start, others }: { version: number; start: CriteriaForm; others: string[] }) {
  const [f, setF] = useState(start);
  const [state, action, saving] = useActionState<SaveCriteriaState, FormData>(save, {});
  // tags and titles the user takes off on the review step, as "category\ntag" or "category\ntitle:…"
  const [removed, setRemoved] = useState<string[]>([]);
  const [cancelled, setCancelled] = useState<SaveCriteriaState | null>(null);      // the step the user backed out of
  const [switched, setSwitched] = useState(false);      // the location mode was changed for the user
  const [replaced, setReplaced] = useState<string[]>([]);      // hand-tagged categories whose new tags the user chose
  const [sent, setSent] = useState(JSON.stringify(start));
  const [savedForm, setSavedForm] = useState(JSON.stringify(start));
  const [seen, setSeen] = useState(state);
  if (seen !== state) { setSeen(state); if (state.saved) setSavedForm(sent); }
  const live = cancelled === state ? {} as SaveCriteriaState : state;
  const dirty = JSON.stringify(f) !== savedForm;
  useUnsaved(dirty && !saving);                 // a first save ends by moving to matches, before the form reads as saved
  const form = useRef<HTMLFormElement>(null);
  const review = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state.error && state.field) {
      const at = form.current?.querySelector<HTMLElement>(`[data-field="${state.field}"]`);
      at?.scrollIntoView({ block: "center" });
      at?.querySelector<HTMLElement>("input, select, textarea, button")?.focus({ preventScroll: true });
    } else if (state.review || state.confirm) { review.current?.scrollIntoView({ block: "center" }); review.current?.focus({ preventScroll: true }); }
  }, [state]);

  const keeps = (r: { name: string; previous?: string[] }) => !!r.previous && !replaced.includes(r.name);
  const approved = live.review?.map((r) => ({ name: r.name, description: r.description, keep: keeps(r), tags: r.tags.map((t) => t.tag).filter((t) => !removed.includes(`${r.name}\n${t}`)), titles: r.titles.filter((t) => !removed.includes(`${r.name}\ntitle:${t}`)) }));
  // nothing left to search, or a title-only-safe search with every title taken off
  const unusable = !!approved?.some((r, i) => !r.keep && (live.review![i]!.titles.length ? !r.titles.length : !r.tags.length));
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
  // "Anywhere" ignores places, so the first place listed turns it into a mode that uses them (and clearing them turns it back)
  const setPlaces = (text: string) => {
    const has = readPlaces(text).length > 0;
    if (has && !places.length && f.locationMode === "anywhere") { setSwitched(true); setF({ ...f, locations: text, locationMode: "local_or_remote_anywhere" }); }
    else if (!has && switched) { setSwitched(false); setF({ ...f, locations: text, locationMode: "anywhere" }); }
    else setF({ ...f, locations: text });
  };
  return (
    <form ref={form} method="post" className="stack" noValidate onSubmit={(e) => {
      e.preventDefault();
      if (saving || unusable) return;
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
              {isNew ? <label>Name of the new category<input autoComplete="off" value={c.name} aria-invalid={invalid("categories")} onChange={(e) => category(i, { name: e.target.value })} /></label> : <label className="check"><input type="checkbox" checked={c.enabled} onChange={(e) => category(i, { enabled: e.target.checked })} /><strong>{c.name}</strong></label>}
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
        <label>Which jobs by location<select value={f.locationMode} onChange={(e) => { setSwitched(false); setF({ ...f, locationMode: e.target.value }); }}>{LOCATION_MODES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        <p className="muted">{LOCATION_HELP[f.locationMode]}{switched ? " Changed from “Anywhere” because you listed a place." : ""}</p>
        <label>My places, one per line, like Chicago, IL<textarea rows={3} value={f.locations} aria-invalid={invalid("locations")} onChange={(e) => setPlaces(e.target.value)} /></label>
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
      <AdvancedCriteria form={f} change={setF} others={others} error={live.error} field={live.field} />
      <input type="hidden" name="form" value={JSON.stringify(f)} />
      <input type="hidden" name="version" value={version} />
      {approved ? <input type="hidden" name="tags" value={JSON.stringify(approved)} /> : null}
      {live.review ? (
        <div className="panel stack" ref={review} tabIndex={-1}>
          <h2>Check what will be searched for</h2>
          {live.review.map((r) => {
            const box = (key: string, label: React.ReactNode) => <label className="check" key={key}><input type="checkbox" checked={!removed.includes(key)} onChange={(e) => setRemoved(e.target.checked ? removed.filter((k) => k !== key) : [...removed, key])} />{label}</label>;
            return (
              <fieldset className="card" key={r.name}>
                <legend>{r.name}</legend>
                {r.previous ? (
                  <>
                    <p className="muted">Your current search tags: {r.previous.map((t) => t.replaceAll("_", " ")).join(", ") || "none"}</p>
                    {r.tags.length || r.titles.length ? (
                      <>
                        <label className="check"><input type="radio" checked={keeps(r)} onChange={() => setReplaced(replaced.filter((n) => n !== r.name))} />Keep my current tags</label>
                        <label className="check"><input type="radio" checked={!keeps(r)} onChange={() => setReplaced([...replaced, r.name])} />Use these new ones instead</label>
                      </>
                    ) : <p className="muted">Nothing better was found for the new wording, so your current tags stay.</p>}
                  </>
                ) : null}
                {r.titles.length ? (
                  <>
                    <p className="muted">Job title must include one of:</p>
                    {r.titles.map((t) => box(`${r.name}\ntitle:${t}`, t))}
                    {r.tags.length ? <p className="muted">and the job must be in one of:</p> : null}
                  </>
                ) : null}
                {r.tags.map((t) => box(`${r.name}\n${t.tag}`, <>{t.tag.replaceAll("_", " ")} <span className="muted">({t.n.toLocaleString("en-US")} open postings)</span></>))}
                {r.open == null ? <p className="muted">Couldn’t count matching jobs just now. You can still save.</p> : <p>{r.open ? <><b>About {r.open.toLocaleString("en-US")} open jobs</b> fit your location, level and pay choices, with everything ticked. Each day brings only a limited number, with a few at most from one company, so your first list will be shorter.</> : "No open jobs fit this and your location, level and pay choices right now. You can still save; new postings are checked every day."}</p>}
                {r.warning ? <p className="problem" role="status">{r.warning}</p> : null}
              </fieldset>
            );
          })}
          {JSON.stringify(f) !== sent ? <p className="muted">You changed something since this count. Press Cancel, then Save criteria to count again.</p> : null}
          <p>Untick anything that isn&apos;t the work you mean. Nothing is saved yet.{live.confirm ? ` Saving also checks the ${live.confirm.open} open jobs on your list again; you can make one change like this per day.` : ""}</p>
          <p className="row">
            <button type="submit" className="primary" name="confirmed" value="yes" aria-disabled={saving || unusable || undefined}>{saving ? "Saving…" : "Use these and save"}</button>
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
