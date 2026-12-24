/**
 * Shown by the error screens when a page left open across a deployment calls a server action that no longer exists.
 * Only a reload fixes that; "Try again" would call the same missing action.
 */
export function Updated() {
  return (
    <div className="panel" role="alert">
      <h1>Job Radar was just updated</h1>
      <p>Reload the page to carry on. Anything you hadn&apos;t saved needs typing again.</p>
      <p><button type="button" className="primary" onClick={() => window.location.reload()}>Reload</button></p>
    </div>
  );
}
