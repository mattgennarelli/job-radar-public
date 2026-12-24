import Link from "next/link";
import { Fragment } from "react";
import { CategorySelect } from "@/components/CategorySelect";
import { FirstMatches } from "@/components/FirstMatches";
import { JobRow } from "@/components/JobRow";
import { Pager } from "@/components/Pager";
import { Legend } from "@/components/Pills";
import { Setup } from "@/components/Setup";
import { dayKey, dayLabel } from "@/lib/days";
import { loadCards, loadContext, loadGroups } from "@/lib/matches";
import { paginate } from "@/lib/page";
import { STATUS_LABEL, STATUSES } from "@/lib/status";
import { requireUser } from "@/lib/supabase";

export default async function Matches({ searchParams }: { searchParams: Promise<{ status?: string; category?: string; page?: string }> }) {
  const { status = "", category = "", page } = await searchParams;
  const { db } = await requireUser();
  const [context, me] = await Promise.all([loadContext(db), db.from("users").select("timezone").maybeSingle()]);
  const all = await loadGroups(db, { context, includeClosed: status === "closed" });
  const zone = (me.data?.timezone as string | undefined) ?? "America/New_York";
  const today = dayKey(new Date(), zone);
  const open = all.filter((g) => !g.closed);
  const newToday = open.filter((g) => dayKey(g.deliveredAt, zone) === today).length;
  const categories = [...new Set(all.map((g) => g.category))].sort();
  // closed jobs are listed only under the Closed filter
  const filtered = all.filter((g) => (status === "closed" ? g.closed : !g.closed && (!status || g.status === status)) && (!category || g.category === category));
  const shown = paginate(filtered, page);
  const cards = await loadCards(db, shown.items);
  if (!all.length && !status) {
    const first = await db.rpc("web_first_matches_status");
    return (<><h1>Matches</h1>{first.data ? <FirstMatches status={first.data} /> : <Setup hasResume={!!context.resumeText} hasCriteria={!!context.crit} />}</>);
  }
  const tabs = [["", "All open", open.length], ...STATUSES.filter((s) => s !== "new").map((s) => [s, STATUS_LABEL[s], open.filter((g) => g.status === s).length]), ["closed", "Closed", null]] as [string, string, number | null][];
  const href = (s: string) => `/matches?${new URLSearchParams({ ...(s && { status: s }), ...(category && { category }) })}`;
  return (
    <>
      <h1>{newToday ? `${newToday} new ${newToday === 1 ? "job" : "jobs"} today` : "No new jobs today"}</h1>
      <p className="muted">{open.length} open on your list, newest first.</p>
      <nav className="filters" aria-label="Filter jobs">
        <div className="tabs">
          {tabs.map(([value, label, n]) => <Link key={value} href={href(value)} aria-current={status === value ? "page" : undefined}>{label}{n == null ? "" : ` ${n}`}</Link>)}
        </div>
        <CategorySelect status={status} category={category} options={categories} />
      </nav>
      <Legend />
      {!filtered.length ? <p className="panel" role="status">Nothing matches those filters. <Link href="/matches">Show all open jobs</Link></p> : null}
      {cards.map((job, i) => {
        const day = dayKey(job.deliveredAt, zone);
        return (
          <Fragment key={job.id}>
            {i === 0 || dayKey(cards[i - 1]!.deliveredAt, zone) !== day ? <h2 className="day">{dayLabel(day, today)}</h2> : null}
            <JobRow job={job} />
          </Fragment>
        );
      })}
      <Pager path="/matches" params={{ ...(status && { status }), ...(category && { category }) }} page={shown.page} pages={shown.pages} />
    </>
  );
}
