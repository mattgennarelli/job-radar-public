"use client";

export default function Problem({ reset }: { error: Error; reset: () => void }) {
  return (
    <main className="narrow">
      <div className="panel" role="alert">
        <h1>This page didn&apos;t load</h1>
        <p>Nothing you saved has changed. It is usually a short connection problem.</p>
        <p><button type="button" className="primary" onClick={reset}>Try again</button></p>
      </div>
    </main>
  );
}
