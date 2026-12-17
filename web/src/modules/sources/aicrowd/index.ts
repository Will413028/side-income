import { load } from "cheerio";
import { parseContestInput, type ContestInput } from "@/modules/listings/public";
import type { Fetcher } from "@/platform/fetch";
import { htmlText } from "../shared/html";
import { pageHtml, pageRequest } from "../shared/job-pages";
import { codePoints } from "../shared/json";
import { setAside } from "../shared/set-aside";
import { collapseSpaces } from "../shared/text";
import { parseIsoTime } from "../shared/time";
import { SourceError, type Collected, type PageSourceSettings } from "../types";

// AIcrowd: public HTML list of running challenges (`?status=running&page=N`, opportunity types plan step 6d;
// measured 2026-12-17 in docs/plans/2026-11-20-opportunity-types/sources.md). Kept by Will's decision D17
// despite `/terms` restricting automated access (same basis as Devpost D9): `robots.txt` allows `*` with
// `Crawl-delay: 10`, and this reads at most a few public pages once a day with `minIntervalMs: 10_000`.
// Every field needed (slug, title, description, organiser, cash/misc prizes, status badge and UTC deadline
// in the badge's `title`) sits on the list card, so no detail page is requested. Region, eligibility, online
// and hackathon flags are absent from the list and stay null.

export const ORIGIN = "https://www.aicrowd.com";
export const pageUrl = (page: number) => `${ORIGIN}/challenges?status=running&page=${page}`;
/** 5 pages of 18 cover up to 90 running challenges (6 seen on 2026-12-17). */
export const MAX_PAGES = 5;

const SLUG_PATH = /^\/challenges\/([A-Za-z0-9][A-Za-z0-9_-]{0,199})\/?$/;
const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = { $: "USD", "€": "EUR", "£": "GBP" };
const UTC_BADGE_TIME = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/;
const NAIVE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/**
 * Active round deadline from `.badge-primary[title]` (`YYYY-MM-DD HH:MM:SS UTC`). Empty/absent stays null;
 * zoneless or other formats are kept as unusable text.
 */
export function deadlineOf(value: string | null | undefined): ContestInput["deadline"] {
  if (value === undefined || value === null) return null;
  const text = value.trim();
  if (!text) return null;
  const m = UTC_BADGE_TIME.exec(text);
  if (m) {
    const t = parseIsoTime(`${m[1]}T${m[2]}Z`);
    return t?.kind === "aware" ? { kind: "instant", at: t.instant.toISOString() } : { kind: "invalid", text };
  }
  return NAIVE_TIME.test(text) ? { kind: "no_timezone", text } : { kind: "invalid", text };
}

/**
 * Keeps all `.prize-item` texts joined in `prize_text`, and parses `budget_max` + `currency` when there is
 * a single `.prize-item-cash` stating one whole positive amount (e.g. `USD 17,000 Prize Money`,
 * `10,000 AUD Prize Money`, `$20,000 Prize Money`). Ranges (`$150,000+`), multi-place breakdowns, or non-cash
 * items leave the amount unknown (null) while keeping `prize_text`.
 */
export function prizeOf(
  cashItems: readonly string[],
  allItems: readonly string[],
): Pick<ContestInput, "prize_text" | "budget_max" | "currency"> {
  const unknown = { budget_max: null, currency: null };
  const all = allItems.map((s) => collapseSpaces(s)).filter(Boolean);
  const joined = all.join("; ");
  const prize_text = joined ? (codePoints(joined) <= 2000 ? joined : [...joined].slice(0, 2000).join("")) : null;
  const cash = cashItems.map((s) => collapseSpaces(s)).filter(Boolean);
  if (cash.length !== 1) return { prize_text, ...unknown };

  const raw = cash[0].replace(/\s+prize\s+money$/i, "").trim();
  let currency: string | undefined;
  let numStr: string | undefined;
  const sym = /^([$€£])\s*(\d{1,3}(?:,\d{3})+|\d+)$/.exec(raw);
  const prefixCode = /^([A-Z]{3})\s+(\d{1,3}(?:,\d{3})+|\d+)$/.exec(raw);
  const suffixCode = /^(\d{1,3}(?:,\d{3})+|\d+)\s+([A-Z]{3})$/.exec(raw);
  if (sym && Object.hasOwn(CURRENCY_SYMBOLS, sym[1])) {
    currency = CURRENCY_SYMBOLS[sym[1]];
    numStr = sym[2];
  } else if (prefixCode) {
    currency = prefixCode[1];
    numStr = prefixCode[2];
  } else if (suffixCode) {
    numStr = suffixCode[1];
    currency = suffixCode[2];
  }
  const amount = numStr ? Number(numStr.replaceAll(",", "")) : NaN;
  if (!currency || !Number.isSafeInteger(amount) || amount <= 0) return { prize_text, ...unknown };
  return { prize_text, budget_max: amount, currency };
}

/** A challenge's slug and canonical URL on `www.aicrowd.com`. */
export function identity(href: string): { id: string; url: string } {
  const u = URL.canParse(href, ORIGIN) ? new URL(href, ORIGIN) : null;
  if (!u || u.protocol !== "https:" || u.origin !== ORIGIN || u.username || u.password || u.port) {
    throw new SourceError("aicrowd: invalid challenge link");
  }
  const m = SLUG_PATH.exec(u.pathname);
  if (!m) throw new SourceError("aicrowd: invalid challenge path");
  return { id: m[1], url: `${ORIGIN}/challenges/${m[1]}` };
}

export type Card = {
  href: string;
  title: string;
  description: string | null;
  organizers: string[];
  cashPrizes: string[];
  allPrizes: string[];
  round: string | null;
  deadlineTitle: string | null;
  tags: string[];
  open: boolean;
  stated: boolean;
};

/** Parses one list page; refuses pages missing the list layout sentinel or cards without status badges. */
export function parseList(html: string): Card[] {
  const $ = load(html, { scriptingEnabled: false });
  const hasFilter = $('form.filter-dropdown-form[action="/challenges"] #status_running').length > 0;
  const hasContainer = $('[data-controller="load-more"]').length > 0;
  if (!hasFilter || !hasContainer) throw new SourceError("aicrowd: unexpected page layout");

  const cards = $(".card-challenge").toArray().map((el): Card => {
    const c = $(el);
    // Each card has an overlay `a.card-img-overlay` (containing the badge) before the title link.
    const link = c.find('a[href^="/challenges/"]:not(.card-img-overlay)').first();
    const primary = c.find(".badge.badge-primary").toArray();
    const success = c.find(".badge.badge-success").toArray();
    const openPrimary = primary.filter((b) => !/completed/i.test($(b).text()));
    const stated = primary.length > 0 || success.length > 0;

    let round: string | null = null;
    let deadlineTitle: string | null = null;
    if (openPrimary.length === 1) {
      round = collapseSpaces($(openPrimary[0]).text()) || null;
      deadlineTitle = ($(openPrimary[0]).attr("title") ?? "").trim() || null;
    } else if (openPrimary.length > 1) {
      let bestMs = -Infinity;
      for (const b of openPrimary) {
        const t = ($(b).attr("title") ?? "").trim();
        const d = deadlineOf(t);
        const ms = d?.kind === "instant" ? Date.parse(d.at) : -Infinity;
        if (round === null || ms > bestMs) {
          bestMs = ms;
          round = collapseSpaces($(b).text()) || null;
          deadlineTitle = t || null;
        }
      }
    }

    const organizers = [
      ...new Set(
        c.find('a[href^="/organizers/"]').toArray()
          .map((o) => collapseSpaces($(o).find("span[title]").attr("title") ?? $(o).text()))
          .filter(Boolean),
      ),
    ];
    const tags = [
      ...new Set(
        c.find(".badge.badge-outline").toArray()
          .map((b) => collapseSpaces($(b).text()))
          .filter(Boolean),
      ),
    ];
    const cashPrizes = c.find(".prize-item.prize-item-cash").toArray().map((p) => collapseSpaces($(p).text())).filter(Boolean);
    const allPrizes = c.find(".prize-item").toArray().map((p) => collapseSpaces($(p).text())).filter(Boolean);

    return {
      href: (link.attr("href") ?? "").trim(),
      title: htmlText(link.html() ?? ""),
      description: htmlText(c.find("p.card-text").first().html() ?? "") || null,
      organizers,
      cashPrizes,
      allPrizes,
      round,
      deadlineTitle,
      tags,
      open: openPrimary.length > 0,
      stated,
    };
  });

  if (cards.some((c) => !c.stated)) throw new SourceError("aicrowd: a card states no status");
  return cards;
}

const textFit = (s: string | null, max: number) => (s && codePoints(s) <= max ? s : null);

/** Normalizes one open challenge card into `ContestInput`; throws `SourceError` when identity or title is missing. */
export function normalize(card: Card): ContestInput {
  const { id, url } = identity(card.href);
  if (codePoints(card.title) < 1 || codePoints(card.title) > 500) throw new SourceError("aicrowd: invalid title");
  return parseContestInput({
    opportunity_type: "contest",
    external_id: id,
    title: card.title,
    company: textFit(card.organizers.join(", ") || null, 500),
    description: textFit(card.description, 2000),
    url,
    canonical_url: url,
    ...prizeOf(card.cashPrizes, card.allPrizes),
    online: null,
    invite_only: null,
    hackathon: null,
    listing_closed: false,
    deadline: deadlineOf(card.deadlineTitle),
    registration_deadline: null,
    extra: { round: card.round, tags: card.tags },
  });
}

function dedupeKey(href: string): string {
  try {
    return identity(href).id;
  } catch {
    return href;
  }
}

/**
 * Pages `status=running` from page 1 until an empty page or `MAX_PAGES`; skips `.badge-success` (`Completed`)
 * cards. Marks `truncated: true` unless an empty page was reached and no open card appeared twice across pages.
 */
export async function scan(fetcher: Fetcher): Promise<{ seen: number; listings: ContestInput[]; truncated: boolean; rejected: number; examined: number }> {
  const contests = new Map<string, ContestInput>();
  const seenKeys = new Set<string>();
  let seen = 0, rejected = 0, examined = 0, ended = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await fetcher.get(pageRequest(pageUrl(page)));
    const cards = parseList(pageHtml("aicrowd", r.body));
    if (!cards.length) {
      ended = true;
      break;
    }
    const open = cards.filter((c) => c.open);
    seen += open.length;
    for (const c of open) seenKeys.add(dedupeKey(c.href));
    const kept = setAside(open, (c) => {
      const l = normalize(c);
      contests.set(l.external_id, l);
      return l;
    });
    rejected += kept.rejected;
    examined += kept.examined;
  }
  const complete = ended && seen === seenKeys.size;
  return { seen, listings: [...contests.values()], truncated: !complete, rejected, examined };
}

export async function aicrowdConnector(fetcher: Fetcher): Promise<Collected<ContestInput>> {
  return { ...(await scan(fetcher)), sourceKept: () => true };
}

export const AICROWD_SETTINGS: Omit<PageSourceSettings, "order"> = {
  opportunityType: "contest",
  label: "AIcrowd",
  name: "aicrowd",
  connector: aicrowdConnector,
  maxTier: "plain",
  // AIcrowd's robots.txt specifies `Crawl-delay: 10` for `*`.
  minIntervalMs: 10_000,
  maxRequestsPerRun: MAX_PAGES,
  // One untruncated read pages through every running challenge; ended ones leave the running list (plan D9).
  completeRead: true,
  disabled: null,
};
