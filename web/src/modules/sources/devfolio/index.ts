import { parseContestInput, type ContestInput } from "@/modules/listings/public";
import type { Fetcher } from "@/platform/fetch";
import { codePoints, isObject } from "../shared/json";
import { USER_AGENT } from "../shared/job-pages";
import { setAside } from "../shared/set-aside";
import { awareInstant, parseIsoTime } from "../shared/time";
import { SourceError, type Collected, type PageSourceSettings } from "../types";

// Devfolio: public JSON list of open and upcoming hackathons (`api.devfolio.co/api/hackathons`,
// opportunity types plan step 6e; measured 2026-12-17 in docs/plans/2026-11-20-opportunity-types/sources.md).
// `robots.txt` allows `*` (only AI training bots are blocked) and `/terms-of-use` states no scraping or
// automated-reading restriction. The list API provides identity (`uuid`), subdomain `slug`, title, Markdown
// description, UTC deadlines (`ends_at`, `hackathon_setting.reg_ends_at`), online/hybrid flags, location,
// privacy/gating flags and themes. Organiser and prizes are absent from the list API (the per-hackathon
// `/prizes` endpoint omits sponsor tracks and mixes perks into USD), so both stay unknown (null).
// The server can filter entries after page slicing, so reads never stop early on a short page; a read is
// complete only when every filter reaches `pages` (or `pages === 0`) with stable `pages` and `count` and
// without duplicate `uuid`s within or across filters.

export const ORIGIN = "https://api.devfolio.co";
export const FILTERS = ["application_open", "upcoming"] as const;
export type DevfolioFilter = (typeof FILTERS)[number];
export const PER_PAGE = 50;
/** 5 pages of 50 cover 250 hackathons per filter (25 open and 6 upcoming measured 2026-12-17). */
export const MAX_PAGES_PER_FILTER = 5;
export const pageUrl = (filter: DevfolioFilter, page: number) =>
  `${ORIGIN}/api/hackathons?filter=${filter}&page=${page}&limit=${PER_PAGE}`;

const MAX_BYTES = 4_000_000;
const UUID_RE = /^[0-9a-f]{32}$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_DESCRIPTION_CODEPOINTS = 15_000;

const textOr = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.trim() && codePoints(v) <= max ? v.trim() : null;

/** A hackathon's subdomain page `https://<slug>.devfolio.co/`, validated with the standard URL parser. */
export function contestUrl(slug: unknown): string {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) throw new SourceError("devfolio: invalid slug");
  const raw = `https://${slug}.devfolio.co/`;
  const u = URL.canParse(raw) ? new URL(raw) : null;
  if (!u || u.protocol !== "https:" || u.hostname !== `${slug}.devfolio.co` || u.username || u.password || u.port) {
    throw new SourceError("devfolio: invalid slug");
  }
  return u.href;
}

/** Submission deadline (`ends_at`): aware RFC 3339 instant, or unusable text preserved as given. */
export function deadlineOf(value: unknown): ContestInput["deadline"] {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return { kind: "invalid", text: JSON.stringify(value) };
  const text = value.trim();
  if (!text) return { kind: "invalid", text: value };
  const t = parseIsoTime(text);
  if (t?.kind === "aware") return { kind: "instant", at: t.instant.toISOString() };
  if (t?.kind === "naive") return { kind: "no_timezone", text: value };
  return { kind: "invalid", text: value };
}

function descriptionOf(tagline: unknown, desc: unknown): string | null {
  const parts = [tagline, desc]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean);
  if (!parts.length) return null;
  const joined = parts.join("\n\n");
  return codePoints(joined) <= MAX_DESCRIPTION_CODEPOINTS
    ? joined
    : [...joined].slice(0, MAX_DESCRIPTION_CODEPOINTS).join("");
}

function locationOf(item: Record<string, unknown>): string | null {
  const parts = [item.city, item.state, item.country]
    .map((v) => textOr(v, 100))
    .filter((v): v is string => v !== null);
  return parts.length ? parts.join(", ") : textOr(item.location, 500);
}

const onlineOf = (isOnline: unknown, isHybrid: unknown): boolean | null =>
  isHybrid === true ? null : typeof isOnline === "boolean" ? isOnline : null;

const inviteOnlyOf = (isPrivate: unknown, tokenproofGating: unknown): boolean | null =>
  isPrivate === true || tokenproofGating === true ? true : null;

/** One hackathon in the contract; throws SourceError when its identity or slug is invalid (`setAside` handles it). */
export function normalize(item: unknown, filter: DevfolioFilter = "application_open"): ContestInput {
  if (!isObject(item)) throw new SourceError("devfolio: a hackathon is not an object");
  const { uuid, name } = item;
  if (typeof uuid !== "string" || !UUID_RE.test(uuid)) throw new SourceError("devfolio: identifier required");
  if (typeof name !== "string" || codePoints(name.trim()) < 1 || codePoints(name) > 500) {
    throw new SourceError("devfolio: invalid title");
  }
  const url = contestUrl(item.slug);
  const setting = isObject(item.hackathon_setting) ? item.hackathon_setting : {};
  const themes = Array.isArray(item.themes)
    ? item.themes
        .map((t) => (isObject(t) ? textOr(t.name, 100) : null))
        .filter((v): v is string => v !== null)
    : [];
  const teamMin = item.team_min;
  const teamSize = item.team_size;

  return parseContestInput({
    opportunity_type: "contest",
    external_id: uuid,
    title: name.trim(),
    company: null,
    description: descriptionOf(item.tagline, item.desc),
    url,
    canonical_url: url,
    location: locationOf(item),
    currency: null,
    budget_min: null,
    budget_max: null,
    prize_text: null,
    online: onlineOf(item.is_online, setting.is_hybrid),
    invite_only: inviteOnlyOf(item.private, setting.tokenproof_gating_enabled),
    hackathon: item.type === "HACKATHON" ? true : null,
    listing_closed: item.status === "publish" ? false : null,
    published_at: null,
    deadline: deadlineOf(item.ends_at),
    registration_deadline: null,
    extra: {
      filter,
      starts_at: awareInstant(item.starts_at),
      registration_starts_at: awareInstant(setting.reg_starts_at),
      registration_closes_at: awareInstant(setting.reg_ends_at),
      timezone: textOr(item.timezone, 100),
      is_hybrid: typeof setting.is_hybrid === "boolean" ? setting.is_hybrid : null,
      application_review: typeof setting.review === "boolean" ? setting.review : null,
      registration_fee: typeof setting.paid === "boolean" ? setting.paid : null,
      university_hackathon: typeof item.is_university_hackathon === "boolean" ? item.is_university_hackathon : null,
      team_size: Number.isSafeInteger(teamMin) && Number.isSafeInteger(teamSize) ? [teamMin, teamSize] : null,
      themes,
    },
  });
}

/** One API page: its entries, total count, and page count. */
export function parsePage(body: Uint8Array): { entries: unknown[]; count: number; pages: number } {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new SourceError("devfolio: page is not JSON");
  }
  if (!isObject(data) || !Array.isArray(data.result) || data.result.length > PER_PAGE) {
    throw new SourceError("devfolio: invalid API envelope");
  }
  const { count, pages } = data;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new SourceError("devfolio: invalid count");
  }
  if (typeof pages !== "number" || !Number.isSafeInteger(pages) || pages < 0) {
    throw new SourceError("devfolio: invalid pages");
  }
  if (pages === 0 && data.result.length > 0) {
    throw new SourceError("devfolio: entries with zero pages");
  }
  return { entries: data.result, count, pages };
}

/**
 * Reads every page of `application_open` and `upcoming` up to each filter's `pages` or the page cap.
 * Complete (`!truncated`) only when every filter reaches its last page (`pages === 0 || page >= pages`)
 * with stable `pages` and `count`, and without repeating any `uuid` within a filter or across filters.
 */
export async function scan(
  fetcher: Fetcher,
): Promise<{ seen: number; listings: ContestInput[]; truncated: boolean; rejected: number; examined: number }> {
  const contests = new Map<string, ContestInput>();
  const allIds = new Set<unknown>();
  let seen = 0;
  let rejected = 0;
  let examined = 0;
  let allFiltersComplete = true;

  for (const filter of FILTERS) {
    const filterIds = new Set<unknown>();
    const pagesSet = new Set<number>();
    const countsSet = new Set<number>();
    let filterSeen = 0;
    let reached = false;

    for (let page = 1; page <= MAX_PAGES_PER_FILTER; page++) {
      const r = await fetcher.get({
        url: pageUrl(filter, page),
        maxBytes: MAX_BYTES,
        timeoutMs: 25_000,
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      });
      const p = parsePage(r.body);
      pagesSet.add(p.pages);
      countsSet.add(p.count);
      filterSeen += p.entries.length;
      seen += p.entries.length;
      for (const e of p.entries) {
        if (isObject(e)) {
          filterIds.add(e.uuid);
          allIds.add(e.uuid);
        }
      }
      const kept = setAside(p.entries, (e) => {
        const c = normalize(e, filter);
        contests.set(c.external_id, c);
        return c;
      });
      rejected += kept.rejected;
      examined += kept.examined;
      if (p.pages === 0 || page >= p.pages) {
        reached = true;
        break;
      }
    }

    if (!(reached && pagesSet.size === 1 && countsSet.size === 1 && filterSeen === filterIds.size)) {
      allFiltersComplete = false;
    }
  }

  const complete = allFiltersComplete && seen === allIds.size;
  return { seen, listings: [...contests.values()], truncated: !complete, rejected, examined };
}

export async function devfolioConnector(fetcher: Fetcher): Promise<Collected<ContestInput>> {
  return { ...(await scan(fetcher)), sourceKept: () => true };
}

export const DEVFOLIO_SETTINGS: Omit<PageSourceSettings, "order"> = {
  opportunityType: "contest",
  label: "Devfolio",
  name: "devfolio",
  connector: devfolioConnector,
  maxTier: "plain",
  minIntervalMs: 1_000,
  maxRequestsPerRun: FILTERS.length * MAX_PAGES_PER_FILTER,
  completeRead: true,
  disabled: null,
};
