import { parseContestInput, type ContestInput } from "@/modules/listings/public";
import type { Fetcher } from "@/platform/fetch";
import { codePoints, isObject } from "../shared/json";
import { setAside } from "../shared/set-aside";
import { awareInstant } from "../shared/time";
import { SourceError, type Collected, type PageSourceSettings } from "../types";

// Unstop: the public JSON search of open hackathons (opportunity types plan step 6f; fields measured
// 2026-12-13 in docs/plans/2026-11-20-opportunity-types/sources.md). robots.txt allows `/api/public/*`
// (the longer rule wins over `Disallow: /api/*`, RFC 9309). Only hackathons (Will 2026-12-13): the
// competitions search adds campus quizzes and case competitions. From 2026-12-15, CloudFront blocked the
// VM at `plain`, `browser_like` (pages 2–3), and `stealth` (cold-start and same-session, 2026-12-17), and
// also blocks the project's custom User-Agent even on residential IPs. Consequently `unstop` is disabled
// on VM daily runs in catalog.ts and fed from a residential host via `scripts/fetch-source-stdout.ts`,
// posted to /sources/unstop/pages, at `plain` tier with `{ Accept: "application/json" }` only (no custom
// User-Agent). A page may hold fewer entries than asked and `total` counts a few more than any read
// returns (205 stated, 200 read, measured), so the read ends at the list's `last_page`, not at a short
// page or at `total`. Region and eligibility rules are kept as the organiser states them and never read
// as a filter: an India-centred listing is not excluded by guess.

const ORIGIN = "https://unstop.com";
export const PER_PAGE = 100;
export const pageUrl = (page: number) => `${ORIGIN}/api/public/opportunity/search-result?opportunity=hackathons&oppstatus=open&per_page=${PER_PAGE}&page=${page}`;
/** 5 pages of 100 cover the 205 open hackathons listed on 2026-12-13 more than twice. */
export const MAX_PAGES = 5;
const MAX_BYTES = 8_000_000;
const PAGE_PATH = /^hackathons\/[a-z0-9][a-z0-9-]{0,299}$/;

const textOr = (v: unknown, max: number) => (typeof v === "string" && v.trim() && codePoints(v) <= max ? v.trim() : null);

/**
 * The prizes as listed: each rank with its cash amount and currency code, or its words for a prize in kind.
 * The amount is the cash summed when every cash prize has a whole amount in the same currency; otherwise
 * unknown. No cash prize is an unknown amount, not 0.
 */
export function prizeOf(prizes: unknown): Pick<ContestInput, "prize_text" | "budget_max" | "currency"> {
  const list = Array.isArray(prizes) ? prizes.filter(isObject) : [];
  const parts: string[] = [];
  const codes = new Set<string>();
  let sum = 0, whole = true;
  for (const p of list) {
    const rank = textOr(p.rank, 100);
    const amount = typeof p.cash === "number" && p.cash > 0 ? p.cash : null;
    const code = textOr(p.currencyCode, 10);
    const words = amount !== null ? `${code ?? ""} ${amount}`.trim() : textOr(p.others, 300);
    if (words === null) continue;
    parts.push(rank ? `${rank}: ${words}` : words);
    if (amount === null) continue;
    if (!Number.isSafeInteger(amount) || code === null || !/^[A-Z]{3}$/.test(code)) whole = false;
    else codes.add(code);
    sum += amount;
  }
  const prize_text = parts.length ? parts.join("; ").slice(0, 2000) : null;
  if (!whole || codes.size !== 1 || !Number.isSafeInteger(sum)) return { prize_text, budget_max: null, currency: null };
  return { prize_text, budget_max: sum, currency: [...codes][0] };
}

const online = (region: unknown) => (region === "online" ? true : region === "offline" ? false : null);

function placeOf(address: unknown): string | null {
  if (!isObject(address)) return null;
  const parts = [address.city, address.state, address.country].map((v) => textOr(v, 100)).filter((v) => v !== null);
  return parts.length ? parts.join(", ") : null;
}

/** One hackathon in the contract; throws SourceError when its identity is missing (`setAside` sets that one aside). */
export function normalize(item: unknown): ContestInput {
  if (!isObject(item)) throw new SourceError("unstop: a hackathon is not an object");
  const { id, title, public_url } = item;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new SourceError("unstop: identifier required");
  if (typeof title !== "string" || codePoints(title.trim()) < 1 || codePoints(title) > 500) throw new SourceError("unstop: invalid title");
  if (typeof public_url !== "string" || !PAGE_PATH.test(public_url)) throw new SourceError("unstop: invalid page path");
  const url = `${ORIGIN}/${public_url}`;
  // `end_date` is an instant with its offset (`2026-12-28T00:00:00+05:30`); one without is kept as text, unusable.
  const end = item.end_date;
  const at = awareInstant(end);
  const deadline: ContestInput["deadline"] = end === undefined || end === null ? null
    : at !== null ? { kind: "instant", at }
    : { kind: "invalid", text: typeof end === "string" ? end : JSON.stringify(end) };
  const regn = isObject(item.regnRequirements) ? item.regnRequirements : {};
  const min = regn.min_team_size, max = regn.max_team_size;
  const eligible = Array.isArray(item.filters)
    ? item.filters.filter((f) => isObject(f) && f.type === "eligible").map((f) => textOr((f as Record<string, unknown>).name, 100)).filter((v) => v !== null)
    : [];
  return parseContestInput({
    opportunity_type: "contest", external_id: String(id), title: title.trim(),
    company: isObject(item.organisation) ? textOr(item.organisation.name, 500) : null,
    url, canonical_url: url, location: placeOf(item.address_with_country_logo),
    ...prizeOf(item.prizes),
    online: online(item.region),
    invite_only: null,
    hackathon: true,
    listing_closed: item.regn_open === 1 ? false : item.regn_open === 0 ? true : null,
    deadline,
    // Registration closes at an instant; the contract's registration deadline is a date (to the end of its
    // day in Taipei, rebuild plan D7), which would overstate it, so the instant is kept in `extra`.
    registration_deadline: null,
    extra: {
      region: textOr(item.region, 50),
      registration_fee: typeof item.isPaid === "boolean" ? item.isPaid : null,
      registration_closes_at: awareInstant(regn.end_regn_dt),
      team_size: Number.isSafeInteger(min) && Number.isSafeInteger(max) ? [min, max] : null,
      eligible,
      eligibility: textOr(regn.eligibility, 2000),
    },
  });
}

/** One API page: its entries and the list's last page. */
export function parsePage(body: Uint8Array): { entries: unknown[]; lastPage: number; total: number } {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new SourceError("unstop: page is not JSON");
  }
  const page = isObject(data) ? data.data : null;
  if (!isObject(page) || !Array.isArray(page.data) || page.data.length > PER_PAGE) throw new SourceError("unstop: invalid API envelope");
  const lastPage = page.last_page;
  if (typeof lastPage !== "number" || !Number.isSafeInteger(lastPage) || lastPage < 1) throw new SourceError("unstop: no last page");
  const total = page.total;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) throw new SourceError("unstop: no total");
  return { entries: page.data, lastPage, total };
}

/**
 * Pages from 1 to the list's last page or the page cap; keeps each hackathon once by id, as last read.
 * `truncated` unless the read reached the last page, every page stated the same last page and the same
 * total, and no hackathon was shown twice. `total` itself is not matched to the count read (it states a few
 * more than any read returns), but it changes when a hackathon opens or closes between two page requests,
 * which shifts the pages and can hide one entry without showing another twice.
 */
export async function scan(fetcher: Fetcher): Promise<{ seen: number; listings: ContestInput[]; truncated: boolean; rejected: number; examined: number }> {
  const contests = new Map<string, ContestInput>();
  const ids = new Set<unknown>();
  const lastPages = new Set<number>();
  const totals = new Set<number>();
  let seen = 0, rejected = 0, examined = 0, reached = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await fetcher.get({ url: pageUrl(page), maxBytes: MAX_BYTES, timeoutMs: 25_000, headers: { Accept: "application/json" } });
    const p = parsePage(r.body);
    lastPages.add(p.lastPage);
    totals.add(p.total);
    const hackathons = p.entries.filter((e) => isObject(e) && e.type === "hackathons");
    seen += hackathons.length;
    for (const e of hackathons) ids.add((e as Record<string, unknown>).id);
    const kept = setAside(hackathons, (e) => {
      const c = normalize(e);
      contests.set(c.external_id, c);
      return c;
    });
    rejected += kept.rejected;
    examined += kept.examined;
    if (page >= p.lastPage) {
      reached = true;
      break;
    }
  }
  const complete = reached && lastPages.size === 1 && totals.size === 1 && seen === ids.size;
  return { seen, listings: [...contests.values()], truncated: !complete, rejected, examined };
}

export async function unstopConnector(fetcher: Fetcher): Promise<Collected<ContestInput>> {
  return { ...(await scan(fetcher)), sourceKept: () => true };
}

export const UNSTOP_SETTINGS: Omit<PageSourceSettings, "order"> = {
  opportunityType: "contest",
  label: "Unstop", name: "unstop", connector: unstopConnector, maxTier: "plain",
  minIntervalMs: 2_000, maxRequestsPerRun: MAX_PAGES,
  // One untruncated read holds every open hackathon; one that ended leaves the list (plan D9).
  completeRead: true, disabled: null,
};
