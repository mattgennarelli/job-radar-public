import Link from "next/link";
import { JobRow } from "@/components/JobRow";
import { Pager } from "@/components/Pager";
import { Legend } from "@/components/Pills";
import { loadCards, loadGroups } from "@/lib/matches";
import { paginate } from "@/lib/page";
import { STATUS_LABEL, type Status } from "@/lib/status";
import { requireUser } from "@/lib/supabase";

const ORDER: Status[] = ["applied", "interested", "new", "not_interested"];
const HEADING: Partial<Record<Status, string>> = { new: "Notes only" };

export default async function Tracker({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const { page } = await searchParams;
  const { db } = await requireUser();
  const tracked = (await loadGroups(db)).filter((g) => g.status !== "new" || g.notes).sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
  const shown = paginate(tracked, page);
  const cards = await loadCards(db, shown.items);
  return (
    <>
      <h1>Tracker</h1>
      {!tracked.length ? (
        <div className="panel"><h2>Nothing tracked yet</h2><p>Mark a job Interested or Applied, or write a note on it, and it is listed here.</p><p><Link href="/matches">Go to your matches</Link></p></div>
      ) : <><p className="muted">{tracked.length} {tracked.length === 1 ? "job" : "jobs"} you have marked or written about.</p><Legend /></>}
      {ORDER.map((s) => {
        const here = cards.filter((c) => c.status === s);
        return here.length ? (
          <section key={s}>
            <h2 className="day">{HEADING[s] ?? STATUS_LABEL[s]} ({tracked.filter((g) => g.status === s).length})</h2>
            {here.map((job) => <JobRow key={job.id} job={job} />)}
          </section>
        ) : null;
      })}
      <Pager path="/tracker" params={{}} page={shown.page} pages={shown.pages} />
    </>
  );
}
