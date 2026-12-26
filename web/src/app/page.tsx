import { getPgDb, type PgDb } from "@/db/pg/client";
import type { OpportunityType } from "@/db/pg/schema";
import { listApplied, listContests, listJobs, listPicks, listQuery, runStale, type PageView } from "@/services/pages";
import { withPageLog } from "./_lib/page-log";
import { AppliedList, ContestList, contestHref, JobList, NoticeLine, pageHref, PicksList, Shell, StaleLine } from "./_lib/views";

export const dynamic = "force-dynamic";

type Search = Promise<Record<string, string | string[] | undefined>>;

/** One loader per type: a type added to OPPORTUNITY_TYPES does not compile until it has its own. */
async function load(type: OpportunityType, db: PgDb, now: Date, view: PageView, page: number) {
  switch (type) {
    case "job":
      if (view === "picks") return <PicksList data={await listPicks(db, now)} />;
      if (view === "applied") return <AppliedList data={await listApplied(db, now)} />;
      return <JobList data={await listJobs(db, now, view, page)} />;
    case "contest": // listQuery gives a contest no other view
      return <ContestList data={await listContests(db, now, view === "picks" || view === "applied" ? "candidates" : view, page)} />;
  }
}
const ACTIVE = { job: "jobs", contest: "contests" } as const satisfies Record<OpportunityType, string>;

/** The listing page (plan step 3c): today's picks, or one page of a view of one opportunity type (`?type=`, jobs when left out). */
export default async function Page({ searchParams }: { searchParams: Search }) {
  const params = await searchParams;
  const { type, view, page } = listQuery(params);
  const db = getPgDb(), now = new Date();
  // The stale check stays out of listJobs: the daily run times listJobs as the list query's budget.
  const [list, stale] = await withPageLog(`/?type=${type}&view=${view}&page=${page}`, () => Promise.all([
    load(type, db, now, view, page),
    runStale(db, now),
  ]));
  const one = (value: string | string[] | undefined) => (typeof value === "string" ? value : undefined);
  return <Shell active={ACTIVE[type]}>
    <StaleLine stale={stale} />
    <NoticeLine notice={one(params.notice)} undo={one(params.undo)} at={one(params.at)} back={(type === "job" ? pageHref : contestHref)(view, page)} />
    {list}
  </Shell>;
}
