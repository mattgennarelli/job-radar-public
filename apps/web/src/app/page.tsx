import { Pills } from "@/components/Pills";

/**
 * The public front page. Signed-in visitors never see it: src/proxy.ts sends them to their matches.
 * The invite address comes from INVITE_EMAIL: a deployment setting, not part of the code.
 */
export const dynamic = "force-dynamic";           // INVITE_EMAIL is read when the page is served

// One job, made up, drawn with the same markup and styles as a real match so it stays readable at any width.
const EXAMPLE = [
  { kind: "met", title: "Met", text: "Forecasting in Excel", quote: "Built weekly demand forecasts in Excel for 200 products" },
  { kind: "partial", title: "Partly met", text: "3+ years in demand or supply planning", quote: "Planning Analyst, Northwind Foods, Jul 2024 to present", note: "About two years so far." },
  { kind: "not_met", title: "Missing", text: "CPIM certification", note: "No certification is listed." },
];
const STEPS = [
  ["Add your resume", "Upload it once and check what was read."],
  ["Say what you want", "Describe the work in your own words, then places, pay and level."],
  ["Read your morning brief", "What you meet, what you’re missing, and the employer’s own apply link."],
];

export default function Home() {
  const invite = process.env.INVITE_EMAIL;
  return (
    <main className="landing">
      <header className="top"><span className="brand">Job Radar</span><a href="/login">Sign in</a></header>
      <section className="hero">
        <div>
          <p className="eyebrow">A daily job brief</p>
          <h1>Know which jobs you qualify for before you apply</h1>
          <p className="sub">Stop reading postings you were never going to get. Job Radar reads employers&apos; own career sites every day and shows you, requirement by requirement, where your resume stands.</p>
          <nav className="cta" aria-label="Get started">
            {invite ? <a className="button primary" href={`mailto:${invite}?subject=${encodeURIComponent("Job Radar invite")}`}>Request an invite</a> : null}
            <a className="button" href="/login">Sign in</a>
          </nav>
          <p className="muted">Invite only. The example shows a made-up person and company.</p>
        </div>
        <figure className="example" aria-label="Example: one job checked against a resume">
          <div className="excerpt">
            <h2>Demand Planner</h2>
            <p className="muted"><strong>Contoso Foods</strong>, Springfield</p>
            <p className="fit"><Pills fit={{ met: 1, partial: 1, not_met: 1, unclear: 0 }} /><span><b>1 of 3 met</b>, 1 partly, 1 missing</span></p>
            <div className="why">
              {EXAMPLE.map((r) => (
                <section key={r.kind}>
                  <h3 className={r.kind}>{r.title}</h3>
                  <p>{r.text}</p>
                  {r.quote ? <blockquote>{r.quote}</blockquote> : null}
                  {r.note ? <p className="muted">{r.note}</p> : null}
                </section>
              ))}
            </div>
          </div>
        </figure>
      </section>
      <h2>How it works</h2>
      <ol className="how">
        {STEPS.map(([title, text], i) => <li key={title}><span>{i + 1}</span><b>{title}</b><p>{text}</p></li>)}
      </ol>
    </main>
  );
}
