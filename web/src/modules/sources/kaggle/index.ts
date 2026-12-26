import { load } from "cheerio";
import { parseContestInput, type ContestInput } from "@/modules/listings/public";
import { ZodError } from "zod";
import { FetchError, type Fetcher } from "@/platform/fetch";
import { codePoints } from "../shared/json";
import { htmlText } from "../shared/html";
import { AccessChallenge, pageHtml, renderRequest } from "../shared/job-pages";
import { SourceError, type Collected, type PageSourceSettings } from "../types";

// Kaggle: the browser tier gets a reCAPTCHA check page on some reads, the stealth tier does not (plan D15;
// measured on the VM 2026-11-22). The list page renders each competition as a link `/competitions/<slug>`
// holding an icon (`trophy`, or `rocket_launch` for a hackathon) and the title; beside the link, in the same card, a prize (`$100,000`, `3 Swag`,
// `Kudos`) and a state: the grid cards say `N … to go` or `Ongoing` (Knowledge competitions, no deadline,
// not read), the list rows say only when they started (`20 days ago`). The deadline is on each competition's
// page: its timeline gives `<Month D, YYYY> - Final Submission Deadline` (or the label first) and the note
// `All deadlines are at 11:59 PM UTC on the corresponding day`, so the deadline is 23:59 UTC that day (a date
// without the note, D12); the entry deadline is the registration deadline. Community-hosted pages have no such
// timeline: their host's `Final submission deadline: <date> [at HH:MM UTC]` line is read, any other wording is
// not, and an open one is then stored with the deadline unknown. The page's `Close` field says
// `N … to go` while it is open and a date once closed. A check page fails the source: on the list it has no
// competition link (the render answers 422, shown as `browser_tier`), on a competition page it is caught by its
// title (shared/job-pages.ts) or by having neither a `Close` field nor a deadline under a heading that is not the card's title (one under the card's own title, such as a course, is left out). These dates are text in the page, not times the browser renders, so the render's zone does
// not matter (D16 applies to the browser tier's zone-free times only).

export const ORIGIN = "https://www.kaggle.com";
export const LIST_URL = `${ORIGIN}/competitions`;
export const LIST_WAIT = "a[href^='/competitions/']";
/** Every competition page shows its title; community-hosted pages have no timeline heading (6 of 21 open
 * on 2026-11-22: a wait for it answered 422 after the whole budget). */
export const DETAIL_WAIT = "h1";
/** Pages read per run (20 cards `… to go` on 2026-11-22); more is a truncated read. */
export const MAX_DETAILS = 40;

export type Card = { slug: string; title: string; hackathon: boolean; prize: string | null; state: "to_go" | "ongoing" | "unknown" };

/** `/competitions/<slug>` with one segment on kaggle.com, read with the URL parser (query and fragment dropped); null otherwise. */
export function idOf(href: string | undefined): string | null {
  const u = href && URL.canParse(href.trim(), ORIGIN) ? new URL(href.trim(), ORIGIN) : null;
  const m = u && u.origin === ORIGIN ? /^\/competitions\/([a-z0-9][a-z0-9-]{1,99})\/?$/.exec(u.pathname) : null;
  return m ? m[1] : null;
}

const TO_GO = /^(?:\d+|an?) (?:minute|hour|day|week|month|year)s? to go$/i;

/** The texts of the elements without element children, in page order: the rendered page puts adjacent fields in
 * sibling spans, so its flattened text glues them (`Close10 days to go`, `$75,0002 months to go`; measured). */
function leaves($: ReturnType<typeof load>, root: Parameters<ReturnType<typeof load>>[0]): string[] {
  return $(root).find("*").toArray().filter((e) => $(e).children().length === 0 && !["script", "style"].includes(e.tagName)).map((e) => $(e).text().replace(/\s+/g, " ").trim()).filter(Boolean);
}

function stateOf(texts: string[]): "to_go" | "ongoing" | null {
  return texts.some((t) => TO_GO.test(t)) ? "to_go" : texts.includes("Ongoing") ? "ongoing" : null;
}

/** The first path segment after `/competitions/` of any link to a Kaggle competition page (any depth, any slug shape). */
function competitionOf(href: string | undefined): string | null {
  const u = href && URL.canParse(href.trim(), ORIGIN) ? new URL(href.trim(), ORIGIN) : null;
  return u && /(^|\.)kaggle\.com$/.test(u.hostname) ? (/^\/competitions\/([^/]+)/.exec(u.pathname)?.[1] ?? null) : null;
}

/** The competition cards on the rendered list page, each once (the first shown); refuses a page with none. */
export function parseList(html: string): Card[] {
  const $ = load(html, { scriptingEnabled: false });
  const cards = new Map<string, Card>();
  for (const el of $("a[href]").toArray()) {
    const a = $(el);
    const slug = idOf(a.attr("href"));
    if (!slug || cards.has(slug)) continue;
    // The grid card's prize and state sit beside its link, not in it (measured on the VM 2026-11-22: the
    // link holds the icon, title, summary and team count): climb from the link until the container shows a
    // state, and never into one that links to another competition (any `/competitions/…` path counts).
    let card = a;
    while (!stateOf(leaves($, card.get(0)!)) && !card.is("body")) {
      const up = card.parent();
      if (!up.length || up.is("body") || new Set(up.find("a[href]").toArray().map((x) => competitionOf($(x).attr("href"))).filter(Boolean)).size > 1) break;
      card = up;
    }
    const titleEl = a.find("div").filter((_, d) => $(d).children().length === 0 && $(d).text().trim() !== "").first();
    const texts = leaves($, card.get(0)!);
    const row = card.find("span").toArray().map((s) => $(s).text().trim()).find((t) => t.includes(" · "));
    const heading = card.find("h2").first().text().trim();
    cards.set(slug, {
      slug, title: titleEl.text().trim() || (a.attr("aria-label") ?? "").trim(),
      hackathon: a.find(".google-symbols").first().text().trim() === "rocket_launch",
      prize: (row ? row.split(" · ")[0].trim() : heading) || null,
      state: stateOf(texts) ?? "unknown",
    });
  }
  if (!cards.size) throw new SourceError("kaggle: no competition cards");
  return [...cards.values()];
}

/** `$75,000` as an amount in USD; any other text keeps the text only. */
export function prizeOf(text: string | null): Pick<ContestInput, "prize_text" | "budget_max" | "currency"> {
  if (!text || codePoints(text) > 200) return { prize_text: null, budget_max: null, currency: null };
  const m = /^\$(\d{1,3}(?:,\d{3})*|\d+)$/.exec(text);
  const amount = m ? Number(m[1].replace(/,/g, "")) : NaN;
  return m && Number.isSafeInteger(amount) ? { prize_text: text, budget_max: amount, currency: "USD" } : { prize_text: text, budget_max: null, currency: null };
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DATE = `(${MONTHS.join("|")}) (\\d{1,2}), (\\d{4})`;

function isoDate(month: string, day: string, year: string): string | null {
  const [m, d, y] = [MONTHS.indexOf(month), Number(day), Number(year)];
  const t = new Date(Date.UTC(y, m, d));
  return t.getUTCMonth() === m && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : null;
}

/** The first `<date> - <label>` or `<label> - <date>` in the page text; null when none is a real date. */
function dateFor(text: string, label: string): string | null {
  const m = new RegExp(`${DATE}\\s*-\\s*${label}|${label}\\s*-\\s*${DATE}`).exec(text);
  if (!m) return null;
  return m[1] ? isoDate(m[1], m[2], m[3]) : isoDate(m[4], m[5], m[6]);
}

/**
 * A community host's own line `Final submission deadline: <Month D, YYYY>`, with ` at HH:MM UTC` or
 * `, HH:MM AM/PM UTC` after it read as that instant, without a time as a date (measured 2026-11-22 on two
 * pages); any other wording is not read.
 */
function colonDeadline(text: string): ContestInput["deadline"] {
  const m = new RegExp(`Final submission deadline:\\s*${DATE}(?:(?: at|,)\\s*(\\d{1,2}):(\\d{2})\\s*(AM|PM)?\\s*UTC(?![+\\-−]\\s*\\d))?`, "i").exec(text);
  const date = m ? isoDate(m[1], m[2], m[3]) : null;
  if (!m || !date) return null;
  if (m[4] === undefined) return { kind: "date", date };
  let h = Number(m[4]);
  const min = Number(m[5]);
  if (m[6]) h = (h % 12) + (m[6].toUpperCase() === "PM" ? 12 : 0);
  if ((m[6] ? Number(m[4]) < 1 || Number(m[4]) > 12 : h > 23) || min > 59) return null;
  return { kind: "instant", at: `${date}T${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}:00.000Z` };
}

/** Text compared across the list and a page: every run of whitespace, no-break spaces included, as one space. */
const squash = (t: string) => t.replace(/\s+/g, " ").trim();

export type Detail = { open: boolean | null; deadline: ContestInput["deadline"]; entry: string | null; title: string | null; host: string | null; standard: boolean };

export function parseDetail(html: string): Detail {
  const text = htmlText(html);
  const $ = load(html, { scriptingEnabled: false });
  const texts = leaves($, "body");
  // The first `Close` leaf followed by `… to go` (open) or a date (closed); any other `Close` (a dialog's
  // button) is passed over.
  const closed = new RegExp(`^(?:${MONTHS.map((m) => m.slice(0, 3)).join("|")}) \\d{1,2}, \\d{4}$`);
  const value = texts.find((t, i) => i > 0 && texts[i - 1] === "Close" && (TO_GO.test(t) || closed.test(t)));
  const open = value === undefined ? null : TO_GO.test(value);
  const final = dateFor(text, "Final Submission Deadline");
  const utc = /All deadlines are at 11:59 PM UTC/.test(text);
  const colon = final ? null : colonDeadline(text);
  const entry = /Entry Deadline\s*-\s*Same as the Final Submission Deadline/.test(text) ? final : dateFor(text, "Entry Deadline");
  const title = $("h1").first().text().trim() || null;
  const host = /Competition Host\s*(.{1,200}?)\s*Prizes & Awards/.exec(text)?.[1].trim() ?? null;
  // Kaggle's own timeline carries this label; a community host's page does not (measured 2026-11-22).
  const standard = text.includes("Final Submission Deadline");
  return { open, deadline: final ? (utc ? { kind: "instant", at: `${final}T23:59:00.000Z` } : { kind: "date", date: final }) : colon, entry, title, host, standard };
}

export function normalize(card: Card, detail: Detail): ContestInput {
  const title = detail.title ?? card.title;
  if (codePoints(title) < 1 || codePoints(title) > 500) throw new SourceError("kaggle: invalid title");
  const url = `${ORIGIN}/competitions/${card.slug}`;
  return parseContestInput({
    opportunity_type: "contest", external_id: card.slug, title, company: detail.host && codePoints(detail.host) <= 500 ? detail.host : null, url, canonical_url: url,
    ...prizeOf(card.prize),
    // Kaggle competitions are submitted on the site; online says nothing about who may enter.
    online: true, invite_only: null, hackathon: card.hackathon, listing_closed: false,
    deadline: detail.deadline, registration_deadline: detail.entry,
    extra: {},
  });
}

export async function scan(fetcher: Fetcher): Promise<{ seen: number; listings: ContestInput[]; truncated: boolean; rejected: number; examined: number }> {
  // Only the cards that say `… to go` are open: the list rows' `… ago` is when they closed (measured: a row
  // `20 days ago` whose page says `Close Nov 2, 2026`, 20 days before), and `Ongoing` has no deadline.
  const cards = parseList(pageHtml("kaggle", (await fetcher.get(renderRequest(LIST_URL, LIST_WAIT))).body));
  // No card in either known state means the card wording changed: fail rather than read nothing.
  if (!cards.some((c) => c.state !== "unknown")) throw new SourceError("kaggle: no card shows `… to go` or `Ongoing`");
  const open = cards.filter((c) => c.state === "to_go");
  // Cards past the cap are left out rather than written without their page's deadline (which would
  // overwrite a stored one); the read is then truncated.
  const read = open.slice(0, MAX_DETAILS);
  const listings: ContestInput[] = [];
  let rejected = 0, examined = 0, rendered = 0, standard = 0, courses = 0;
  for (const c of read) {
    examined++;
    try {
      const detail = parseDetail(pageHtml("kaggle", (await fetcher.get(renderRequest(`${ORIGIN}/competitions/${c.slug}`, DETAIL_WAIT))).body));
      rendered++;
      if (detail.standard || detail.deadline) standard++;
      // Every competition page shows its `Close` field: a page with neither it nor a deadline is not one.
      // Headed by the card's own title it is that card's page in another layout (a course listed with
      // `… to go`, measured on the VM 2026-12-12) and is left out like a closed page, counted: more such
      // pages than half of those rendered is a layout or render change (a heading drawn before the rest),
      // which fails the run below rather than leaving competitions out unseen.
      // Otherwise it is a check page the title pattern does not know, so the source is blocked.
      if (detail.open === null && !detail.deadline) {
        if (detail.title !== null && squash(detail.title) === squash(c.title)) {
          examined--;
          courses++;
          continue;
        }
        throw new AccessChallenge("kaggle: a page that is not a competition page");
      }
      // A page that shows itself closed is left out. An open community page (no Kaggle timeline label) whose
      // host writes the deadline in other words is stored with the deadline unknown; a page with Kaggle's
      // timeline whose deadline is not read is set aside, so a deadline stored by an earlier read is kept.
      if (detail.open === false) {
        examined--;
        continue;
      }
      if (!detail.deadline && (detail.standard || detail.open !== true)) throw new SourceError("kaggle: no final submission deadline");
      listings.push(normalize(c, detail));
    } catch (e) {
      // One page that fails to render or read is set aside (counted; services/collect fails the run when
      // more than half are); the check page, an access refusal and the request cap are not one page's problem.
      if (e instanceof FetchError) {
        if (e.kind === "request_limit") return { seen: open.length, listings, truncated: true, rejected, examined: examined - 1 };
        if (e.kind === "http_status" && [401, 403, 429].includes(e.status ?? 0)) throw e;
      } else if (e instanceof AccessChallenge || !(e instanceof SourceError || e instanceof ZodError)) throw e;
      rejected++;
    }
  }
  // No page with Kaggle's own timeline label or any read deadline means the page layout (or its render)
  // changed: fail the run rather than store every competition without its deadline.
  if (courses * 2 > rendered) throw new SourceError(`kaggle: ${courses} of ${rendered} pages show neither a close field nor a deadline`);
  if (rendered > 0 && standard === 0) throw new SourceError("kaggle: no detail page shows a final submission deadline");
  return { seen: open.length, listings, truncated: open.length > MAX_DETAILS, rejected, examined };
}

export async function kaggleConnector(fetcher: Fetcher): Promise<Collected<ContestInput>> {
  return { ...(await scan(fetcher)), sourceKept: () => true };
}

export const KAGGLE_SETTINGS: Omit<PageSourceSettings, "order"> = {
  opportunityType: "contest",
  label: "Kaggle", name: "kaggle", connector: kaggleConnector, maxTier: "stealth",
  minIntervalMs: 5_000, maxRequestsPerRun: 1 + MAX_DETAILS,
  // The list page shows the current competitions; a scroll-loaded tail is not measured, so a read is not
  // taken as complete (plan D9): a competition no read shows ages out.
  completeRead: false, disabled: null,
};
