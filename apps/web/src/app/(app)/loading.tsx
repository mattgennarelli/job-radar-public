export default function Loading() {
  return (
    <div role="status">
      <span className="sr">Loading</span>
      <div className="skeleton" style={{ width: "45%", height: 28 }} />
      <div className="skeleton" style={{ width: "30%" }} />
      {[0, 1, 2, 3].map((i) => (
        <div className="job" key={i}><div className="skeleton" style={{ width: "40%", height: 20 }} /><div className="skeleton" style={{ width: "65%" }} /><div className="skeleton" style={{ height: 34 }} /></div>
      ))}
    </div>
  );
}
