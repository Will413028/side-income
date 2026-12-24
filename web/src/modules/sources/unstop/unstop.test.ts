import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgDb } from "@/db/pg/client";
import { listingBy } from "@/modules/listings/public";
import { FetchError, type Fetcher, type FetchRequest } from "@/platform/fetch";
import { collectSource } from "@/services/collect";
import { MAX_PAGES, normalize, pageUrl, PER_PAGE, prizeOf, scan, UNSTOP_SETTINGS, unstopConnector } from ".";
import { freshPg } from "../../../../tests/helpers/pg";

// Opportunity types plan step 6f. Synthetic hackathons shaped on the fields measured 2026-12-13 (the plan's
// sources.md, Unstop row); no captured page.

/** A Fetcher over {url: body}; an unknown URL fails as the network does. */
const serving = (pages: Record<string, string>): Fetcher & { urls: string[]; sent: FetchRequest[] } => {
  const sent: FetchRequest[] = [];
  return {
    get urls() {
      return sent.map((r) => r.url);
    },
    sent,
    get requests() {
      return sent.length;
    },
    async get(req) {
      sent.push(req);
      if (!Object.hasOwn(pages, req.url)) throw new FetchError("network", "unknown url");
      return { status: 200, body: new TextEncoder().encode(pages[req.url]), tier: "plain" };
    },
  };
};

const cash = (rank: string, amount: number, code = "INR") => ({ rank, cash: amount, currencyCode: code, prize_type: "cash", others: "" });
const hackathon = (id: number, changes: Record<string, unknown> = {}) => ({
  id, title: `Example Hackathon ${id}`, type: "hackathons", status: "LIVE", regn_open: 1, region: "online", visibility: "public",
  public_url: `hackathons/example-hackathon-${id}`, end_date: "2026-12-28T00:00:00+05:30", isPaid: false,
  organisation: { name: "Example Org" }, prizes: [cash("1st Prize", 10000), cash("2nd Prize", 3000)],
  address_with_country_logo: { city: "", state: "", country: null },
  regnRequirements: { end_regn_dt: "2026-12-26T00:00:00+05:30", min_team_size: 1, max_team_size: 4, eligibility: null },
  filters: [{ type: "eligible", name: "Undergraduate" }, { type: "eligible", name: "All" }],
  ...changes,
});
/** The API's pages over this list; `rows` per page may be fewer than PER_PAGE (measured: 97 of 100). */
const api = (all: unknown[], rows = PER_PAGE, total = all.length) => {
  const lastPage = Math.max(1, Math.ceil(all.length / rows));
  const pages: Record<string, string> = {};
  for (let p = 1; p <= lastPage; p++) pages[pageUrl(p)] = JSON.stringify({ data: { current_page: p, last_page: lastPage, per_page: PER_PAGE, total, data: all.slice((p - 1) * rows, p * rows) } });
  return pages;
};
const many = (n: number, from = 1) => Array.from({ length: n }, (_, i) => hackathon(from + i));

describe("unstop normalize", () => {
  it("an open hackathon as the API gives it", () => {
    expect(normalize(hackathon(1859127))).toEqual({
      opportunity_type: "contest", external_id: "1859127", title: "Example Hackathon 1859127", company: "Example Org", description: null,
      url: "https://unstop.com/hackathons/example-hackathon-1859127", canonical_url: "https://unstop.com/hackathons/example-hackathon-1859127",
      location: null, currency: "INR", budget_min: null, budget_max: 13000, prize_text: "1st Prize: INR 10000; 2nd Prize: INR 3000",
      online: true, invite_only: null, hackathon: true, listing_closed: false, published_at: null,
      deadline: { kind: "instant", at: "2026-12-27T18:30:00.000Z" }, registration_closes_at: "2026-12-25T18:30:00.000Z", registration_deadline: null,
      extra: { region: "online", registration_fee: false, team_size: [1, 4], eligible: ["Undergraduate", "All"], eligibility: null },
    });
  });

  it("an id that is not a positive integer, a missing title or a page path off the hackathon list is set aside", () => {
    for (const changes of [{ id: "1/2" }, { id: -3 }, { id: 1.5 }, { title: " " }, { public_url: "../x" }, { public_url: "competitions/x-1" }]) {
      expect(() => normalize(hackathon(1, changes))).toThrow(/unstop/);
    }
  });

  it("an end date without its offset is kept as text, unusable; a missing one is unknown", () => {
    expect(normalize(hackathon(1, { end_date: "2026-12-28 00:00:00" })).deadline).toEqual({ kind: "invalid", text: "2026-12-28 00:00:00" });
    expect(normalize(hackathon(1, { end_date: null })).deadline).toBeNull();
  });

  it("registration closed is a closed listing; offline and hybrid are not online; a stated place is the location", () => {
    expect(normalize(hackathon(1, { regn_open: 0 })).listing_closed).toBe(true);
    expect(normalize(hackathon(1, { regn_open: undefined })).listing_closed).toBeNull();
    expect(normalize(hackathon(1, { region: "offline" })).online).toBe(false);
    expect(normalize(hackathon(1, { region: "hybrid" })).online).toBeNull();
    expect(normalize(hackathon(1, { address_with_country_logo: { city: "Pune", state: "Maharashtra", country: "India" } })).location).toBe("Pune, Maharashtra, India");
  });

  it("an organiser's stated eligibility is kept as text, never read as a rule", () => {
    expect(normalize(hackathon(1, { regnRequirements: { eligibility: "Open to residents of India" } }))).toMatchObject({ registration_closes_at: null, extra: { eligibility: "Open to residents of India", team_size: null } });
  });
});

describe("unstop prizes", () => {
  it("the cash prizes summed in their one currency, ranks in the text", () => {
    expect(prizeOf([cash("Winner", 500, "USD")])).toEqual({ prize_text: "Winner: USD 500", budget_max: 500, currency: "USD" });
  });

  it("no cash prize leaves the amount unknown, not 0; a non-cash prize keeps its words", () => {
    expect(prizeOf([])).toEqual({ prize_text: null, budget_max: null, currency: null });
    expect(prizeOf([{ rank: "Winner", cash: 0, prize_type: "kind", others: "Goodies and certificates" }])).toEqual({ prize_text: "Winner: Goodies and certificates", budget_max: null, currency: null });
  });

  it("two currencies keep the text and leave the amount unknown", () => {
    expect(prizeOf([cash("1st", 100, "USD"), cash("2nd", 5000, "INR")])).toEqual({ prize_text: "1st: USD 100; 2nd: INR 5000", budget_max: null, currency: null });
  });

  it("a cash prize without its currency code, or not a whole amount, leaves the amount unknown", () => {
    expect(prizeOf([cash("1st", 100, "")]).budget_max).toBeNull();
    expect(prizeOf([cash("1st", 10.5)]).budget_max).toBeNull();
  });
});

describe("unstop pages", () => {
  it("asks for the open hackathons only, 100 a page from page 1", () => {
    const u = new URL(pageUrl(1));
    expect([u.origin + u.pathname, Object.fromEntries(u.searchParams)]).toEqual(["https://unstop.com/api/public/opportunity/search-result", { opportunity: "hackathons", oppstatus: "open", per_page: "100", page: "1" }]);
  });

  it("reads every page up to the list's last page, even pages shorter than asked", async () => {
    const f = serving(api(many(200), 97, 205));
    const got = await unstopConnector(f);
    expect([f.urls, got.seen, got.listings.length, got.truncated]).toEqual([[pageUrl(1), pageUrl(2), pageUrl(3)], 200, 200, false]);
    expect(got.listings.every(got.sourceKept)).toBe(true);
  });

  it("an entry of another type is not a hackathon and is not counted", async () => {
    const got = await scan(serving(api([hackathon(1), hackathon(2, { type: "quizzes" })])));
    expect([got.seen, got.listings.map((l) => l.external_id), got.rejected]).toEqual([1, ["1"], 0]);
  });

  it("stops at the page cap and marks the read truncated", async () => {
    const f = serving(api(many(PER_PAGE * (MAX_PAGES + 1))));
    const got = await scan(f);
    expect([f.urls.length, UNSTOP_SETTINGS.maxRequestsPerRun, got.truncated]).toEqual([MAX_PAGES, MAX_PAGES, true]);
  });

  it("a hackathon shown twice is kept once, as last read, and the read is not complete", async () => {
    const got = await scan(serving(api([hackathon(1), hackathon(1, { title: "Second reading" })])));
    expect([got.listings.map((l) => l.title), got.truncated]).toEqual([["Second reading"], true]);
  });

  it("a last page that changes between pages means the list moved: not complete", async () => {
    const pages = api(many(150));
    pages[pageUrl(2)] = pages[pageUrl(2)].replace('"last_page":2', '"last_page":3');
    pages[pageUrl(3)] = JSON.stringify({ data: { current_page: 3, last_page: 3, per_page: PER_PAGE, total: 150, data: [] } });
    expect((await scan(serving(pages))).truncated).toBe(true);
  });

  it("a total that changes between pages means an entry opened or closed and the pages shifted: not complete", async () => {
    const pages = api(many(150));
    pages[pageUrl(2)] = pages[pageUrl(2)].replace('"total":150', '"total":149');
    expect((await scan(serving(pages))).truncated).toBe(true);
  });

  it("sets aside one hackathon without its identity and keeps the others", async () => {
    const got = await scan(serving(api([hackathon(1), hackathon(2, { public_url: "../x" }), hackathon(3)])));
    expect([got.listings.map((l) => l.external_id), got.rejected, got.examined]).toEqual([["1", "3"], 1, 3]);
  });

  it("refuses a page that is not JSON, has no list, no last page or no total", async () => {
    for (const body of ["<html>", JSON.stringify({ data: [] }), JSON.stringify({ data: { data: [] } }), JSON.stringify({ data: { last_page: "1", total: 0, data: [] } }), JSON.stringify({ data: { last_page: 1, data: [] } })]) {
      await expect(scan(serving({ [pageUrl(1)]: body }))).rejects.toThrow(/unstop/);
    }
  });

  it("an empty list reads nothing and is not truncated", async () => {
    expect(await scan(serving(api([])))).toMatchObject({ seen: 0, listings: [], truncated: false });
  });

  it("uses the plain tier with 2 s pacing, Accept JSON, and no custom User-Agent", async () => {
    expect(UNSTOP_SETTINGS.maxTier).toBe("plain");
    expect(UNSTOP_SETTINGS.minIntervalMs).toBe(2_000);
    const f = serving(api([hackathon(1)]));
    await scan(f);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].timeoutMs).toBe(25_000);
    expect(f.sent[0].waitFor).toBeUndefined();
    expect(f.sent[0].headers).toEqual({ Accept: "application/json" });
  });
});

describe("unstop through intake", () => {
  let db: PgDb, close: () => Promise<void>;
  beforeAll(async () => ({ db, close } = await freshPg()));
  afterAll(async () => close());
  beforeEach(async () => db.execute(sql`truncate listings cascade`));
  const NOW = new Date("2026-12-13T02:00:00Z");

  it("stores hackathons, an unknown prize and deadline as null, and a second read inserts no rows", async () => {
    const pages = api([hackathon(1), hackathon(2, { prizes: [], end_date: null, region: "offline" })]);
    const first = await collectSource(db, "unstop", NOW, serving(pages));
    expect(first.intake).toEqual({ inserted: 2, updated: 0, unchanged: 0, versioned: 0 });
    expect(await listingBy(db, "unstop", "1")).toMatchObject({ opportunityType: "contest", budgetMax: 13000, currency: "INR", deadlineKind: "instant", hackathon: true, online: true, inviteOnly: null });
    expect(await listingBy(db, "unstop", "2")).toMatchObject({ budgetMax: null, currency: null, prizeText: null, deadlineKind: null, deadlineAt: null, online: false, hardExcluded: false });
    const second = await collectSource(db, "unstop", new Date(NOW.getTime() + 86_400_000), serving(pages));
    expect(second.intake).toEqual({ inserted: 0, updated: 0, unchanged: 2, versioned: 0 });
  });

  it("marks a hackathon gone although another entry is refused, and keeps the refused one unless its id is unreadable", async () => {
    await collectSource(db, "unstop", NOW, serving(api([hackathon(1), hackathon(2), hackathon(3), hackathon(4)])));
    const later = new Date(NOW.getTime() + 86_400_000);
    await collectSource(db, "unstop", later, serving(api([hackathon(3), hackathon(4), { ...hackathon(2), id: "2" }])));
    expect((await listingBy(db, "unstop", "1"))?.goneAt).toBeNull();
    const run = await collectSource(db, "unstop", later, serving(api([hackathon(3), hackathon(4), hackathon(2, { title: "" })])));
    expect([run.rejected, run.intake.gone]).toEqual([1, 1]);
    expect((await listingBy(db, "unstop", "1"))?.goneAt).toEqual(later);
    expect(await listingBy(db, "unstop", "2")).toMatchObject({ goneAt: null, lastSeenAt: later, title: "Example Hackathon 2" });
  });

  it("marks a hackathon gone when a complete read no longer lists it, and not when the read was cut short", async () => {
    await collectSource(db, "unstop", NOW, serving(api([hackathon(1), hackathon(2)])));
    await collectSource(db, "unstop", NOW, serving(api([hackathon(1), hackathon(1)])));
    expect((await listingBy(db, "unstop", "2"))?.goneAt).toBeNull();
    await collectSource(db, "unstop", NOW, serving(api([hackathon(1)])));
    expect((await listingBy(db, "unstop", "2"))?.goneAt).toEqual(NOW);
  });
});
