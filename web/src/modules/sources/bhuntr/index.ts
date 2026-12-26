import { load } from "cheerio";
import { z } from "zod";
import { parseContestInput, type ContestInput } from "@/modules/listings/public";
import type { Fetcher } from "@/platform/fetch";
import { codePoints, isObject } from "../shared/json";
import { htmlText } from "../shared/html";
import { pageHtml, renderRequest } from "../shared/job-pages";
import { setAside } from "../shared/set-aside";
import { SourceError, type Collected, type PageSourceSettings } from "../types";

// 獎金獵人 (bhuntr): the competition list renders in a browser only (a plain request answers 404; opportunity
// types plan step 6c-1, measured on the VM 2026-11-22). The list page shows the cards of current
// competitions (`bh-contest-card`: title link `/tw/competitions/<id>`, total prize `bh-item-total` as
// `N TWD`, an `is-processing` timeline badge on the open ones); it has no deadline, so the connector renders
// each open card's own page and reads its JSON-LD: `WebPage.about[]` holds one Event per period, named
// `<title> · 收件期間[ · <category>]`, with `endDate` as an instant and `organizer.name` (measured 2026-12-23;
// 21 of 21 ends equal, to the minute, the ones read from the page text before). The text is not read: the site's 2026-12-18
// release dropped the label `徵件期間` the read waited for, and every run failed from the next day. The
// eligibility fields have no measured boundary, so they stay unknown (null) rather than guessed.

export const ORIGIN = "https://bhuntr.com";
export const LIST_URL = `${ORIGIN}/tw/competitions`;
export const LIST_WAIT = "a.bh-title";
/** Detail pages read per run (24 open cards on 2026-11-22); more is a truncated read. */
export const MAX_DETAILS = 30;

export type Card = { id: string; title: string; prize: string | null; open: boolean; badge: boolean };

/** `/tw/competitions/<id>` (18 lowercase alphanumerics on most; a mixed-case slug on one, measured 2026-11-22) on bhuntr.com, read with the URL parser (query and fragment dropped); null otherwise. */
export function idOf(href: string | undefined): string | null {
  const u = href && URL.canParse(href.trim(), ORIGIN) ? new URL(href.trim(), ORIGIN) : null;
  const m = u && u.origin === ORIGIN ? /^\/tw\/competitions\/([A-Za-z0-9][A-Za-z0-9-]{3,79})\/?$/.exec(u.pathname) : null;
  return m ? m[1] : null;
}

/** The cards on the rendered list page, each once (the first shown); refuses a page with no card. */
export function parseList(html: string): Card[] {
  const $ = load(html, { scriptingEnabled: false });
  const cards = new Map<string, Card>();
  for (const el of $(".bh-contest-card").toArray()) {
    const c = $(el);
    const link = c.find("a.bh-title").first();
    const id = idOf(link.attr("href"));
    const amount = htmlText(c.find(".bh-item-total .bh-amount").not(".bh-amount-mobile").first().html() ?? "");
    const currency = htmlText(c.find(".bh-item-total .bh-currency").first().html() ?? "");
    const card = { id: id ?? "", title: htmlText(link.html() ?? ""), prize: amount ? `${amount} ${currency}`.trim() : null, open: c.find(".bh-timeline-block .is-processing").length > 0, badge: c.find(".bh-timeline-block .bh-item").length > 0 };
    if (!cards.has(card.id) || !id) cards.set(id ?? `#${cards.size}`, card);
  }
  if (!cards.size) throw new SourceError("bhuntr: no competition cards");
  // Without any timeline badge no card could be read as open: the layout changed, so the run fails
  // instead of reading nothing.
  if (![...cards.values()].some((c) => c.badge)) throw new SourceError("bhuntr: no card shows a timeline badge");
  return [...cards.values()];
}

/** `1,000,000 TWD` as an amount; any other text keeps the text only. */
export function prizeOf(text: string | null): Pick<ContestInput, "prize_text" | "budget_max" | "currency"> {
  if (!text || codePoints(text) > 200) return { prize_text: null, budget_max: null, currency: null };
  const m = /^(\d{1,3}(?:,\d{3})*|\d+) ([A-Z]{3})$/.exec(text);
  const amount = m ? Number(m[1].replace(/,/g, "")) : NaN;
  return m && Number.isSafeInteger(amount) ? { prize_text: text, budget_max: amount, currency: m[2] } : { prize_text: text, budget_max: null, currency: null };
}

/** The Events the page's JSON-LD WebPage is about; a script that is not JSON is skipped. */
function eventsOf(html: string): Record<string, unknown>[] {
  const $ = load(html, { scriptingEnabled: false });
  return $('script[type="application/ld+json"]').toArray().flatMap((el) => {
    let data: unknown;
    try {
      data = JSON.parse($(el).text());
    } catch {
      return [];
    }
    const nodes: unknown[] = isObject(data) && Array.isArray(data["@graph"]) ? data["@graph"] : [data];
    return nodes.flatMap((n) => (isObject(n) && Array.isArray(n.about) ? n.about : [])).filter((e): e is Record<string, unknown> => isObject(e) && e["@type"] === "Event");
  });
}

const SUBMISSION = / · 收件期間(?: · |$)/;
const INSTANT = z.iso.datetime({ offset: true });

/**
 * The end of the submission period. With one period per category the latest end is the competition's:
 * entries are taken until then. Voting and result events are not deadlines. Undefined when the page has no
 * submission event; null (unknown) when any of them has no end with a zone, since that one may be the latest.
 */
export function periodEnd(html: string): string | null | undefined {
  const periods = eventsOf(html).filter((e) => typeof e.name === "string" && SUBMISSION.test(e.name));
  if (!periods.every((e) => INSTANT.safeParse(e.endDate).success)) return null;
  return periods.map((e) => new Date(e.endDate as string).toISOString()).sort().at(-1);
}

/** The organiser's name from the page's JSON-LD Events; null when absent or unreadable. */
export function organiserOf(html: string): string | null {
  for (const e of eventsOf(html)) {
    const name = isObject(e.organizer) ? e.organizer.name : null;
    if (typeof name === "string" && name.trim() && codePoints(name) <= 500) return name.trim();
  }
  return null;
}

export type Detail = { end: string | null | undefined; organiser: string | null };

export function normalize(card: Card, detail: Detail | null): ContestInput {
  if (!card.id) throw new SourceError("bhuntr: identifier required");
  if (codePoints(card.title) < 1 || codePoints(card.title) > 500) throw new SourceError("bhuntr: invalid title");
  // An open competition has a submission period: a page without one was not read whole, and storing it
  // would overwrite a known deadline and organiser with unknown.
  if (detail?.end === undefined) throw new SourceError("bhuntr: no submission period on the page");
  const url = `${ORIGIN}/tw/competitions/${card.id}`;
  return parseContestInput({
    opportunity_type: "contest", external_id: card.id, title: card.title, company: detail.organiser, url, canonical_url: url,
    ...prizeOf(card.prize),
    online: null, invite_only: null, hackathon: null, listing_closed: false,
    deadline: detail.end ? { kind: "instant", at: detail.end } : null,
    registration_deadline: null,
    extra: {},
  });
}

export async function scan(fetcher: Fetcher): Promise<{ seen: number; listings: ContestInput[]; truncated: boolean; rejected: number; examined: number }> {
  const open = parseList(pageHtml("bhuntr", (await fetcher.get(renderRequest(LIST_URL, LIST_WAIT))).body)).filter((c) => c.open);
  const withId = open.filter((c) => c.id);
  // Cards past the cap are left out rather than written without their page's deadline (which would
  // overwrite a stored one); the read is then truncated.
  const read = withId.slice(0, MAX_DETAILS);
  const details = new Map<string, Detail>();
  // A detail page that fails to render fails the run (a request failure).
  for (const c of read) {
    const html = pageHtml("bhuntr", (await fetcher.get(renderRequest(`${ORIGIN}/tw/competitions/${c.id}`))).body);
    details.set(c.id, { end: periodEnd(html), organiser: organiserOf(html) });
  }
  // No readable period on any page read means the page's data changed: fail the run
  // rather than store every deadline as unknown.
  if (details.size && ![...details.values()].some((d) => d.end)) throw new SourceError("bhuntr: no detail page shows its period");
  const kept = setAside([...read, ...open.filter((c) => !c.id)], (c) => normalize(c, details.get(c.id) ?? null));
  return { seen: open.length, listings: kept.listings, truncated: withId.length > MAX_DETAILS, rejected: kept.rejected, examined: kept.examined };
}

export async function bhuntrConnector(fetcher: Fetcher): Promise<Collected<ContestInput>> {
  return { ...(await scan(fetcher)), sourceKept: () => true };
}

export const BHUNTR_SETTINGS: Omit<PageSourceSettings, "order"> = {
  opportunityType: "contest",
  label: "獎金獵人", name: "bhuntr", connector: bhuntrConnector, maxTier: "browser",
  minIntervalMs: 3_000, maxRequestsPerRun: 1 + MAX_DETAILS,
  // The list page shows the current competitions only; no pagination was seen, but a scroll-loaded tail is
  // not measured, so a read is not taken as complete (plan D9): a competition no read shows ages out.
  completeRead: false, disabled: null,
};
