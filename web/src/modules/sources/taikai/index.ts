import { load } from "cheerio";
import { parseContestInput, type ContestInput } from "@/modules/listings/public";
import type { Fetcher } from "@/platform/fetch";
import { lastById } from "../shared/embedded";
import { pageHtml, pageRequest } from "../shared/job-pages";
import { codePoints, isObject } from "../shared/json";
import { setAside } from "../shared/set-aside";
import { awareInstant } from "../shared/time";
import { SourceError, type Collected, type PageSourceSettings } from "../types";

// Taikai (opportunity types plan step 6g-2, D18): the public hackathon list, whose data is the Apollo cache in
// the page's __NEXT_DATA__; measured 2026-12-23 in docs/plans/2026-11-20-opportunity-types/sources.md. The page
// holds the 20 newest and its address has no paging. A hackathon has steps with a start and a name the organiser
// words freely, and no submission deadline: the deadline stays unknown rather than guessed (Will 2026-12-24).
// So `isClosed` is what ends a stored one, and leaving the page is (gone_at): the page is taken as every open
// hackathon unless the oldest one it shows is open too (19 of the 20 were closed on 2026-12-23). An open one
// older than the page's last is missed.

export const ORIGIN = "https://taikai.network";
export const LIST_URL = `${ORIGIN}/hackathons`;
const ID = /^[a-z0-9]{20,40}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;

type Cache = Record<string, unknown>;
/** The cache entry a `{__ref}` points to; an empty object when there is none. */
const follow = (cache: Cache, ref: unknown): Record<string, unknown> => {
  const target = isObject(ref) && typeof ref.__ref === "string" && Object.hasOwn(cache, ref.__ref) ? cache[ref.__ref] : null;
  return isObject(target) ? target : {};
};

/** The page's cache, the hackathons in list order, and how many the site has; refuses a page without them. */
export function parseList(html: string): { cache: Cache; items: unknown[]; total: number } {
  let data: unknown;
  try {
    data = JSON.parse(load(html, { scriptingEnabled: false })("script#__NEXT_DATA__").text());
  } catch {
    throw new SourceError("taikai: page data is not JSON");
  }
  const props = isObject(data) && isObject(data.props) ? data.props : {};
  const cache = isObject(props.apolloState) ? props.apolloState : {};
  const query = isObject(cache.ROOT_QUERY) ? cache.ROOT_QUERY : {};
  const field = (name: string) => Object.entries(query).find(([k]) => k.startsWith(`${name}(`))?.[1];
  const items = field("challenges"), info = field("challengesPageInfo");
  const total = isObject(info) ? info.recordCount : null;
  if (!Array.isArray(items) || !items.length || typeof total !== "number" || !Number.isSafeInteger(total)) throw new SourceError("taikai: no hackathon list on the page");
  return { cache, items, total };
}

/** One hackathon in the contract; throws SourceError when its identity, address or open state is missing. */
export function normalize(cache: Cache, ref: unknown): ContestInput {
  const c = follow(cache, ref), org = follow(cache, c.organization);
  const title = typeof c.name === "string" ? c.name.trim() : "";
  if (typeof c.id !== "string" || !ID.test(c.id) || !title || codePoints(title) > 500 || typeof c.isClosed !== "boolean") throw new SourceError("taikai: identifier, title and state required");
  if (typeof c.slug !== "string" || !SLUG.test(c.slug) || typeof org.slug !== "string" || !SLUG.test(org.slug)) throw new SourceError("taikai: invalid address");
  const url = `${ORIGIN}/${org.slug}/hackathons/${c.slug}`;
  const currency = follow(cache, c.prizeCurrency).name;
  // What `prizeDecimals` does to the amount is not measured (0 on 19 of 20), so any other value is unknown.
  const paid = typeof c.prize === "number" && Number.isSafeInteger(c.prize) && c.prize > 0 && c.prizeDecimals === 0 && typeof currency === "string" && /^[A-Z][A-Z0-9]{2,9}$/.test(currency);
  return parseContestInput({
    opportunity_type: "contest", external_id: c.id, title, company: typeof org.name === "string" && org.name.trim() ? org.name.trim() : null,
    description: typeof c.shortDescription === "string" && c.shortDescription.trim() ? c.shortDescription.trim() : null, url, canonical_url: url,
    budget_max: paid ? c.prize : null, currency: paid ? currency : null, prize_text: null,
    online: null, invite_only: null, hackathon: true, listing_closed: c.isClosed,
    deadline: null, registration_deadline: null,
    // The prize as the site gives it: the only trace of one that is not read as an amount.
    extra: { prize: c.prize ?? null, prize_decimals: c.prizeDecimals ?? null, prize_currency: currency ?? null, step_starts: (Array.isArray(c.steps) ? c.steps : []).map((s) => awareInstant(follow(cache, s).startDate)).filter((s) => s !== null).sort() },
  });
}

export async function taikaiConnector(fetcher: Fetcher, _now: Date): Promise<Collected<ContestInput>> {
  const { cache, items, total } = parseList(pageHtml("taikai", (await fetcher.get(pageRequest(LIST_URL))).body));
  const kept = setAside(items, (ref) => normalize(cache, ref));
  const listings = lastById(kept.listings);
  return { seen: items.length, listings, sourceKept: () => true, truncated: total > items.length && follow(cache, items.at(-1)).isClosed !== true, rejected: kept.rejected, examined: kept.examined };
}

export const TAIKAI_SETTINGS: Omit<PageSourceSettings, "order"> = {
  opportunityType: "contest",
  label: "Taikai", name: "taikai", connector: taikaiConnector,
  maxTier: "plain", minIntervalMs: 3_000, maxRequestsPerRun: 1,
  completeRead: true, disabled: null,
};
