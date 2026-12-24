import Link from "next/link";

/** What a user with no jobs yet still has to do. */
export function Setup({ hasResume, hasCriteria }: { hasResume: boolean; hasCriteria: boolean }) {
  const steps = [[hasResume, "/profile", "Add your resume", "so each job can be checked against it"], [hasCriteria, "/criteria", "Say what you're looking for", "places, pay and at least one kind of work"]] as const;
  return (
    <div className="panel">
      <h2>{hasResume && hasCriteria ? "You're set up" : "No matches yet. Start here"}</h2>
      {hasResume && hasCriteria ? null : (
        <ol className="steps">
          {steps.map(([done, href, title, why]) => (
            <li key={href}>{done ? <span className="done">Done</span> : null}<Link href={href}>{title}</Link><span className="muted">{why}</span></li>
          ))}
        </ol>
      )}
      <p className="muted">Jobs appear here after they have been emailed to you.</p>
    </div>
  );
}
