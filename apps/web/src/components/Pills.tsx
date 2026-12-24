import { FIT_KINDS, fitTotal, type Fit } from "@/lib/fit";

/** One pill per required item. The words next to them say the same, so color and shape are never the only signal. */
export function Pills({ fit }: { fit: Fit }) {
  if (!fitTotal(fit)) return null;
  return (
    <span className="pills" aria-hidden="true">
      {FIT_KINDS.flatMap(([kind, word]) => Array.from({ length: fit[kind] }, (_, i) => <i key={`${kind}${i}`} className={`pill ${kind}`} title={word} />))}
    </span>
  );
}

export function Legend() {
  return (
    <ul className="legend" aria-label="What the marks mean, one per required item">
      {FIT_KINDS.map(([kind, word]) => <li key={kind}><i className={`pill ${kind}`} aria-hidden="true" />{word}</li>)}
    </ul>
  );
}
