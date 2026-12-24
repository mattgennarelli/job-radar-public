"use client";
import { unstable_isUnrecognizedActionError as isStaleAction } from "next/navigation";
import { useEffect } from "react";
import { Updated } from "@/components/Updated";

export default function Problem({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => console.error("page error", error.digest ?? "", error.message), [error]);
  if (isStaleAction(error)) return <Updated />;
  return (
    <div className="panel" role="alert">
      <h1>This page didn&apos;t load</h1>
      <p>Your saved jobs, notes and settings are unchanged. It is usually a short connection problem.</p>
      <p className="row"><button type="button" className="primary" onClick={reset}>Try again</button><a className="button" href="/matches">Go to matches</a></p>
    </div>
  );
}
