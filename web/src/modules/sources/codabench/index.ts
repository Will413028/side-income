import { parseContestInput, type ContestInput } from "@/modules/listings/public";
import type { Fetcher } from "@/platform/fetch";
import { readDetails, USER_AGENT } from "../shared/job-pages";
import { codePoints, isObject } from "../shared/json";
import { setAside } from "../shared/set-aside";
import { awareInstant } from "../shared/time";
import { SourceError, type Collected, type PageSourceSettings } from "../types";

// Codabench (opportunity types plan step 6g-1, D18): the public JSON list of competitions, newest first,
// then the detail of each one that states a reward; measured 2026-12-23 in
// docs/plans/2026-11-20-opportunity-types/sources.md. Most entries are coursework, copies and tests without a
// reward, so those are not read (Will 2026-12-24); an organiser who leaves the field empty is missed.
// The list has no end date. The detail's `phases[]` have one each, or null for a phase left open.
// Read scope: competitions created within WINDOW_DAYS. Older ones still open are mostly standing benchmarks.

export const ORIGIN = "https://www.codabench.org";
export const PER_PAGE = 100;
export const pageUrl = (page: number) => `${ORIGIN}/api/competitions/public/?page=${page}&page_size=${PER_PAGE}`;
export const detailUrl = (id: number) => `${ORIGIN}/api/competitions/${id}/`;
export const WINDOW_DAYS = 240;
/** 540 competitions fell in the window on 2026-12-23 (6 pages), 60 of them with a reward. */
export const MAX_PAGES = 12;
export const MAX_DETAILS = 120;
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

export async function codabenchConnector(fetcher: Fetcher, now: Date): Promise<Collected<ContestInput>> {
  const get = async (url: string) => (await fetcher.get({ url, maxBytes: MAX_BYTES, timeoutMs: 30_000, headers: { "User-Agent": USER_AGENT, Accept: "application/json" } })).body;
  const since = now.getTime() - WINDOW_DAYS * 86_400_000;
  const ids = new Set<number>();
  let refused = 0, done = false;
  for (let page = 1; page <= MAX_PAGES && !done; page++) {
    const { entries, more } = parsePage(await get(pageUrl(page)));
    let older = false;
    refused += setAside(entries, (e) => {
      const created = isObject(e) ? awareInstant(e.created_when) : null;
      if (!isObject(e) || !Number.isSafeInteger(e.id) || (e.id as number) <= 0 || created === null) throw new SourceError("codabench: entry without an id or date");
      if (Date.parse(created) < since) older = true;
      else if (hasReward(e.reward)) ids.add(e.id as number);
    }).rejected;
    done = older || !more;
  }
  const wanted = [...ids];
  const details = await readDetails(wanted.slice(0, MAX_DETAILS), async (id) => normalize(json(await get(detailUrl(id))), id));
  return {
    seen: wanted.length, listings: details.listings, sourceKept: () => true,
    truncated: !done || wanted.length > MAX_DETAILS || details.truncated,
    rejected: refused + details.rejected, examined: refused + details.examined,
  };
}

export const CODABENCH_SETTINGS: Omit<PageSourceSettings, "order"> = {
  opportunityType: "contest",
  label: "Codabench", name: "codabench", connector: codabenchConnector,
  maxTier: "plain", minIntervalMs: 1_000, maxRequestsPerRun: MAX_PAGES + MAX_DETAILS,
  // Only competitions of the window with a stated reward are read: one that leaves the read can still be open.
  completeRead: false, disabled: null,
};
