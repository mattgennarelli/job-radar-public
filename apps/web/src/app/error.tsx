"use client";
import { unstable_isUnrecognizedActionError as isStaleAction } from "next/navigation";
import { useEffect } from "react";
import { Updated } from "@/components/Updated";

export default function Problem({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => console.error("page error", error.digest ?? "", error.message), [error]);
  if (isStaleAction(error)) return <main className="narrow"><Updated /></main>;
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
