/** Where a new user is in setup. Shown until both the resume and the criteria are saved. */
export function Steps({ current }: { current: 1 | 2 | 3 }) {
  const steps = ["Your resume", "What you're looking for", "Your matches"];
  return (
    <ol className="progress" aria-label={`Setup, step ${current} of 3`}>
      {steps.map((name, i) => (
        <li key={name} aria-current={i + 1 === current ? "step" : undefined} className={i + 1 < current ? "past" : undefined}>
          <span aria-hidden="true">{i + 1 < current ? "✓" : i + 1}</span>{name}
          {i + 1 < current ? <span className="sr"> (done)</span> : null}
        </li>
      ))}
    </ol>
  );
}
