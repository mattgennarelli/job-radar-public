"use client";

export default function Problem({ reset }: { error: Error; reset: () => void }) {
  return (
    <div className="panel" role="alert">
      <h1>This page didn&apos;t load</h1>
      <p>Your saved jobs, notes and settings are unchanged. It is usually a short connection problem.</p>
      <p className="row"><button type="button" className="primary" onClick={reset}>Try again</button><a className="button" href="/matches">Go to matches</a></p>
    </div>
  );
}
