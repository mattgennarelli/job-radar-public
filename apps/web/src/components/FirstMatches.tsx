import Link from "next/link";
import { AutoRefresh } from "./AutoRefresh";
import { Steps } from "./Steps";

/** After onboarding, before the first jobs are in. */
export function FirstMatches({ status }: { status: "queued" | "running" | "done" | "failed" }) {
  if (status === "queued" || status === "running") {
    return (
      <>
        <Steps current={3} />
        <div className="panel" role="status">
          <h2>Checking open jobs against your resume</h2>
          <p>This usually takes a few minutes, and this page updates by itself. You can close it: your first jobs also arrive by email.</p>
          <p className="muted">If nothing has appeared today, they come with tomorrow morning&apos;s email.</p>
          <div className="skeleton" /><div className="skeleton" style={{ width: "70%" }} />
        </div>
        <AutoRefresh seconds={10} />
      </>
    );
  }
  return (
    <div className="panel">
      <h2>{status === "done" ? "Nothing open matches yet" : "Your first check didn't finish"}</h2>
      <p>{status === "done" ? "New postings are checked every morning. If it stays empty, widen your places, pay or kinds of work." : "Nothing is lost: your jobs are checked in the next daily run."}</p>
      <p><Link href="/criteria">Review your criteria</Link></p>
    </div>
  );
}
