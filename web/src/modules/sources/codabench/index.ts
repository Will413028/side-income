import { parseContestInput, type ContestInput } from "@/modules/listings/public";
import { FetchError, type Fetcher } from "@/platform/fetch";
import { readDetails, USER_AGENT } from "../shared/job-pages";
import { codePoints, isObject } from "../shared/json";
import { setAside } from "../shared/set-aside";
import { awareInstant } from "../shared/time";
import { SourceError, type Collected, type PageSourceSettings } from "../types";

// Codabench (opportunity types plan step 6g-1, D18): every page of the public JSON list of competitions, then
// the detail of each one that states a reward; measured 2026-12-23 in
// docs/plans/2026-11-20-opportunity-types/sources.md. Most entries are coursework, copies and tests without a
// reward, so those are not read (Will 2026-12-24); an organiser who leaves the field empty is missed.
// The list has no end date. The detail's `phases[]` have one each, or null for a phase left open. The read is
// the whole of what the source keeps, whatever its age, so a competition withdrawn or left without its reward
// is marked gone: one without a deadline ends in no other way.

export const ORIGIN = "https://www.codabench.org";
export const PER_PAGE = 100;
export const pageUrl = (page: number) => `${ORIGIN}/api/competitions/public/?page=${page}&page_size=${PER_PAGE}`;
export const detailUrl = (id: number) => `${ORIGIN}/api/competitions/${id}/`;
/** 17 pages on 2026-12-23. */
export const MAX_PAGES = 30;
/** 216 competitions stated a reward on 2026-12-23. */
export const MAX_DETAILS = 400;
/**
 * The site stalls at random: 3 of 9 requests from the VM and 3 of 9 from the development machine did not
 * answer in 12 s on 2026-12-24, and the same addresses answered in 1.5 to 10 s when asked again. So a stalled
 * request is sent again, and the whole read has a budget (the daily run ends after 60 minutes).
 */
const REQUEST_TIMEOUT_MS = 12_000;
const TRIES = 3;
export const BUDGET_MS = 10 * 60_000;
const MAX_BYTES = 4_000_000;

/** Whether the organiser states a reward: the field's text, unless it says there is none. */
export const hasReward = (v: unknown): boolean => typeof v === "string" && v.trim() !== "" && !/^(?:\$?0|none|n\/a)$/i.test(v.trim());

function json(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new SourceError("codabench: response is not JSON");
  }
}

/** One list page: its entries, and whether the site has another page. */
export function parsePage(body: Uint8Array): { entries: unknown[]; more: boolean } {
  const data = json(body);
  if (!isObject(data) || !Array.isArray(data.results) || !(data.next === null || typeof data.next === "string")) throw new SourceError("codabench: invalid API envelope");
  return { entries: data.results, more: data.next !== null };
}

/** The latest phase end: entries are taken until then. Null (unknown) when any phase has no end with a zone. */
export function deadlineOf(phases: unknown): ContestInput["deadline"] {
  if (!Array.isArray(phases) || !phases.length) return null;
  const ends = phases.map((p) => (isObject(p) ? awareInstant(p.end) : null)).filter((e): e is string => e !== null).map((e) => new Date(e).toISOString());
  return ends.length === phases.length ? { kind: "instant", at: ends.sort().at(-1)! } : null;
}

/** One competition's detail in the contract; throws SourceError when its identity is missing or wrong. */
export function normalize(item: unknown, id: number): ContestInput {
  if (!isObject(item) || item.id !== id || item.published !== true) throw new SourceError("codabench: not the published competition asked for");
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const title = text(item.title);
  if (title === null || codePoints(title) > 500) throw new SourceError("codabench: invalid title");
  const url = `${ORIGIN}/competitions/${id}/`;
  return parseContestInput({
    opportunity_type: "contest", external_id: String(id), title, company: text(item.owner_display_name), description: text(item.description), url, canonical_url: url,
    // The reward is free text ("$500 (AUD)", "10.000 $"): kept as written, never read as an amount.
    prize_text: text(item.reward),
    online: null, invite_only: null, hackathon: null, listing_closed: null,
    published_at: awareInstant(item.created_when), deadline: deadlineOf(item.phases), registration_deadline: null, extra: {},
  });
}

/** More than half refused is a format change (services/collect holds the same line on the total, which the many list entries would hide). */
function refuseMost(what: string, rejected: number, examined: number) {
  if (rejected * 2 > examined) throw new SourceError(`codabench: ${rejected} of ${examined} ${what} refused`);
}

export async function codabenchConnector(fetcher: Fetcher, _now: Date, clock: () => number = Date.now): Promise<Collected<ContestInput>> {
  const started = clock();
  const get = async (url: string) => {
    for (let attempt = 1; ; attempt++) {
      // request_limit: readDetails stops there and keeps what was read; on the list it fails the run, without a daily retry.
      if (clock() - started > BUDGET_MS) throw new FetchError("request_limit", "codabench: read over its time budget");
      try {
        return (await fetcher.get({ url, maxBytes: MAX_BYTES, timeoutMs: REQUEST_TIMEOUT_MS, headers: { "User-Agent": USER_AGENT, Accept: "application/json" } })).body;
      } catch (e) {
        if (!(e instanceof FetchError && e.kind === "timeout") || attempt === TRIES) throw e;
      }
    }
  };
  const ids = new Set<number>();
  let refused = 0, entries = 0, more = true;
  for (let page = 1; page <= MAX_PAGES && more; page++) {
    const read = parsePage(await get(pageUrl(page)));
    refused += setAside(read.entries, (e) => {
      if (!isObject(e) || !Number.isSafeInteger(e.id) || (e.id as number) <= 0) throw new SourceError("codabench: entry without an id");
      if (e.reward !== null && typeof e.reward !== "string") throw new SourceError("codabench: entry without a reward field");
      if (hasReward(e.reward)) ids.add(e.id as number);
    }).rejected;
    entries += read.entries.length;
    more = read.more;
  }
  if (!entries) throw new SourceError("codabench: no competitions on the list");
  refuseMost("list entries", refused, entries);
  const wanted = [...ids];
  const details = await readDetails(wanted.slice(0, MAX_DETAILS), async (id) => normalize(json(await get(detailUrl(id))), id));
  refuseMost("details", details.rejected, details.examined);
  return {
    seen: wanted.length, listings: details.listings, sourceKept: () => true,
    // The list alone says which competitions are still public, whether or not each detail was read.
    present: more || refused ? undefined : wanted.map(String),
    truncated: more || wanted.length > MAX_DETAILS || details.truncated,
    rejected: refused + details.rejected, examined: entries + details.examined,
  };
}

export const CODABENCH_SETTINGS: Omit<PageSourceSettings, "order"> = {
  opportunityType: "contest",
  label: "Codabench", name: "codabench", connector: codabenchConnector,
  maxTier: "plain", minIntervalMs: 1_000, maxRequestsPerRun: TRIES * (MAX_PAGES + MAX_DETAILS),
  completeRead: true, disabled: null,
};
