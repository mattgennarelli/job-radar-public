"use client";
import { useState, useTransition } from "react";
import { assist } from "@/app/(app)/criteria/actions";
import type { Suggestion } from "@/lib/assist";
import { NEW_PLACE, placeKeys, type CriteriaForm, type Field, type GroupForm, type PlacePref } from "@/lib/criteria-form";

export function AdvancedCriteria({ form: f, change, others, error, field }: { form: CriteriaForm; change: (f: CriteriaForm) => void; others: string[]; error?: string; field?: Field }) {
  const [text, setText] = useState("");
  const [asked, setAsked] = useState("");
  const [result, setResult] = useState<{ error: string } | Suggestion | null>(null);
  const [asking, start] = useTransition();
  const places = [...new Set(placeKeys(f.locations))];
  const names = f.categories.filter((c) => c.enabled && c.name).map((c) => c.name);
  const ordered = [...f.priority.filter((n) => names.includes(n)), ...names.filter((n) => !f.priority.includes(n))];
  const stale = !!result && asked !== JSON.stringify(f);
  const bad = (k: Field) => (field === k && error ? <p className="problem" role="alert">{error}</p> : null);
  const place = (key: string, p: Partial<PlacePref>) => change({ ...f, places: { ...f.places, [key]: { ...(f.places[key] ?? NEW_PLACE), ...p } } });
  const group = (i: number, g: Partial<GroupForm>) => change({ ...f, groups: f.groups.map((x, j) => (j === i ? { ...x, ...g } : x)) });
  const move = (i: number, by: number) => { const next = [...ordered]; [next[i], next[i + by]] = [next[i + by]!, next[i]!]; change({ ...f, priority: next }); };
  const ask = () => { const now = JSON.stringify(f); start(async () => { setAsked(now); setResult(await assist(now, text).catch(() => ({ error: "Couldn't reach the server. Try again in a minute." }))); }); };
  return (
    <details className="advanced" open={!!error && ["places", "shares", "perCompany", "groups"].includes(field ?? "") || undefined}>
      <summary>Advanced</summary>
      <p className="muted">All optional. Left alone, your matches work as they do now.</p>

      <div className="panel stack">
        <h2>Anything else?</h2>
        <label>Say it in your own words<textarea rows={3} maxLength={600} value={text} onChange={(e) => setText(e.target.value)} /></label>
        <div><button type="button" onClick={ask} disabled={asking || text.trim().length < 3}>{asking ? "Reading…" : "Turn into settings"}</button></div>
        {result && "error" in result ? <p className="problem" role="alert">{result.error}</p> : null}
        {result && !("error" in result) ? (
          <div className="card" role="status">
            {result.changes.length ? <><p><b>Here’s what would change</b></p><ul>{result.changes.map((c) => <li key={c}>{c}</li>)}</ul></> : <p>Nothing here changes a setting.</p>}
            {result.cannot ? <p className="muted">{result.cannot}</p> : null}
            {stale ? <p className="muted">You changed the form since asking. Ask again to apply.</p> : null}
            <p className="row">
              {result.changes.length ? <button type="button" className="primary" disabled={stale} onClick={() => { change(result.form); setResult(null); setText(""); }}>Apply to the form</button> : null}
              <button type="button" onClick={() => setResult(null)}>Discard</button>
            </p>
            <p className="muted">Nothing is saved until you press Save criteria.</p>
          </div>
        ) : null}
      </div>

      <fieldset className="section" data-field="places">
        <legend>Places</legend>
        {places.length ? places.map((key) => {
          const p = f.places[key] ?? NEW_PLACE;
          return (
            <div className="item" key={key}>
              <b>{key}</b>
              <select aria-label={`${key}: how much you want it`} value={p.tier} onChange={(e) => place(key, { tier: e.target.value as PlacePref["tier"] })}><option value="primary">Primary</option><option value="also">Also open to</option></select>
              <label className="percent">Email share<input inputMode="decimal" value={p.share} onChange={(e) => place(key, { share: e.target.value })} />%</label>
              <label className="check"><input type="checkbox" checked={p.cap} onChange={(e) => place(key, { cap: e.target.checked })} />Never more than this</label>
            </div>
          );
        }) : <p className="muted">List places under “Where” to rank them or split your email between them.</p>}
        <p className="muted">Primary places rank higher. Shares are optional: leave them all empty and the best jobs win.</p>
        {bad("places")}
      </fieldset>

      <fieldset className="section" data-field="shares">
        <legend>Categories, most wanted first</legend>
        {ordered.map((n, i) => (
          <div className="item" key={n}>
            {f.priority.length ? <span>{i + 1}</span> : null}
            <b>{n}</b>
            <button type="button" aria-label={`Move ${n} up`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
            <button type="button" aria-label={`Move ${n} down`} disabled={i === ordered.length - 1} onClick={() => move(i, 1)}>↓</button>
            <label className="percent">Email share<input inputMode="decimal" value={f.shares[n] ?? ""} onChange={(e) => change({ ...f, shares: { ...f.shares, [n]: e.target.value } })} />%</label>
          </div>
        ))}
        <p className="muted">{f.priority.length ? <>Higher in the list ranks higher. <button type="button" className="link" onClick={() => change({ ...f, priority: [] })}>Clear the order</button></> : "No order set: all count equally until you move one."}
          {Object.values(f.shares).some(Boolean) ? " A category without a share only fills places the others leave." : ""}</p>
        {bad("shares")}
      </fieldset>

      <fieldset className="section" data-field="perCompany">
        <legend>Companies</legend>
        <label className="percent">Most jobs from one company in one email<input inputMode="numeric" value={f.perCompany} onChange={(e) => change({ ...f, perCompany: e.target.value })} /></label>
        {bad("perCompany")}
        <div data-field="groups" className="stack">
          {f.groups.map((g, i) => (
            <div className="card" key={i}>
              <label>Group name<input value={g.name} onChange={(e) => group(i, { name: e.target.value })} /></label>
              <label>Companies, separated by commas<input value={g.companies} onChange={(e) => group(i, { companies: e.target.value })} /></label>
              <label className="percent">At most, in one email<input inputMode="numeric" value={g.max} onChange={(e) => group(i, { max: e.target.value })} /></label>
              <div><button type="button" className="link" onClick={() => change({ ...f, groups: f.groups.filter((_, j) => j !== i) })}>Remove this group</button></div>
            </div>
          ))}
          <div><button type="button" onClick={() => change({ ...f, groups: [...f.groups, { name: "", companies: "", max: "2" }] })}>Add a company group</button></div>
          {bad("groups")}
        </div>
      </fieldset>

      <fieldset className="section">
        <legend>Never show</legend>
        <label>Companies, one per line<textarea rows={2} value={f.blockedCompanies} onChange={(e) => change({ ...f, blockedCompanies: e.target.value })} /></label>
        <label>Words in the job title, one per line<textarea rows={3} value={f.blockedTitles} onChange={(e) => change({ ...f, blockedTitles: e.target.value })} /></label>
        <p className="muted">Whole words only: “intern” doesn’t hide “internal audit”.</p>
      </fieldset>

      {others.length ? (
        <div className="panel">
          <h2>Also set for you</h2>
          <p className="muted">These shape your matches and can’t be edited here.</p>
          <ul>{others.map((o) => <li key={o}>{o}</li>)}</ul>
        </div>
      ) : null}
    </details>
  );
}
