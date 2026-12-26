import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgDb } from "@/db/pg/client";
import { listingBy } from "@/modules/listings/public";
import { FetchError, type Fetcher } from "@/platform/fetch";
import { collectSource } from "@/services/collect";
import { AICROWD_SETTINGS, aicrowdConnector, deadlineOf, identity, MAX_PAGES, pageUrl, parseList, prizeOf, scan } from ".";
import { freshPg } from "../../../../tests/helpers/pg";

// Opportunity types plan step 6d. fixtures/ is the connector's ground truth: synthetic pages shaped on the
// running challenges list measured 2026-12-17 (no captured page).

const fixture = (f: string) => readFileSync(path.join(import.meta.dirname, "fixtures", f), "utf8");

/** A Fetcher over {url: body}; an unknown URL fails as the network does. */
const serving = (pages: Record<string, string>): Fetcher & { urls: string[] } => {
  const urls: string[] = [];
  return {
    urls,
    get requests() {
      return urls.length;
    },
    async get({ url }) {
      urls.push(url);
      if (!Object.hasOwn(pages, url)) throw new FetchError("network", "unknown url");
      return { status: 200, body: new TextEncoder().encode(pages[url]), tier: "plain" };
    },
  };
};

describe("aicrowd readers", () => {
  it("reads the UTC timestamp on an active badge and rejects naive, non-UTC or invalid dates", () => {
    expect(deadlineOf("2027-06-17 06:17:00 UTC")).toEqual({ kind: "instant", at: "2027-06-17T06:17:00.000Z" });
    expect(deadlineOf("")).toBeNull();
    expect(deadlineOf("   ")).toBeNull();
    expect(deadlineOf(null)).toBeNull();
    expect(deadlineOf("2027-06-17 06:17:00")).toEqual({ kind: "no_timezone", text: "2027-06-17 06:17:00" });
    expect(deadlineOf("2027-06-17 06:17:00 EST")).toEqual({ kind: "invalid", text: "2027-06-17 06:17:00 EST" });
    expect(deadlineOf("2027-02-30 06:17:00 UTC")).toEqual({ kind: "invalid", text: "2027-02-30 06:17:00 UTC" });
    expect(deadlineOf("Soon")).toEqual({ kind: "invalid", text: "Soon" });
  });

  it("reads single whole cash amounts and keeps ranges, multi-place text or misc items without an amount", () => {
    expect(prizeOf(["USD 17,000 Prize Money"], ["USD 17,000 Prize Money", "Misc Prizes : USD 8,000 Computer Credit"])).toEqual({
      prize_text: "USD 17,000 Prize Money; Misc Prizes : USD 8,000 Computer Credit", budget_max: 17000, currency: "USD",
    });
    expect(prizeOf(["10,000 AUD Prize Money"], ["10,000 AUD Prize Money"])).toEqual({
      prize_text: "10,000 AUD Prize Money", budget_max: 10000, currency: "AUD",
    });
    expect(prizeOf(["$20,000 Prize Money"], ["$20,000 Prize Money"])).toEqual({
      prize_text: "$20,000 Prize Money", budget_max: 20000, currency: "USD",
    });
    expect(prizeOf(["$ 50,000 Prize Money"], ["$ 50,000 Prize Money"])).toEqual({
      prize_text: "$ 50,000 Prize Money", budget_max: 50000, currency: "USD",
    });
    expect(prizeOf(["$33000 Prize Money"], ["$33000 Prize Money"])).toEqual({
      prize_text: "$33000 Prize Money", budget_max: 33000, currency: "USD",
    });
    expect(prizeOf(["€25,000 Prize Money"], ["€25,000 Prize Money"])).toEqual({
      prize_text: "€25,000 Prize Money", budget_max: 25000, currency: "EUR",
    });
    expect(prizeOf(["£5,000 Prize Money"], ["£5,000 Prize Money"])).toEqual({
      prize_text: "£5,000 Prize Money", budget_max: 5000, currency: "GBP",
    });
    for (const bad of ["$150,000+ Prize Money", "1 x € 1500, 1 x € 500 Prize Money", "2 x DJI Drones Prize Money", "$0 Prize Money", "$1,2 Prize Money"]) {
      expect(prizeOf([bad], [bad])).toEqual({ prize_text: bad, budget_max: null, currency: null });
    }
    expect(prizeOf([], ["3 Authorship/Co-Authorship"])).toEqual({
      prize_text: "3 Authorship/Co-Authorship", budget_max: null, currency: null,
    });
    expect(prizeOf([], [])).toEqual({ prize_text: null, budget_max: null, currency: null });
  });

  it("names a challenge by its slug on www.aicrowd.com and refuses other paths or hosts", () => {
    expect(identity("/challenges/example-vision-2027")).toEqual({
      id: "example-vision-2027", url: "https://www.aicrowd.com/challenges/example-vision-2027",
    });
    expect(identity("https://www.aicrowd.com/challenges/Example_2027/#overview")).toEqual({
      id: "Example_2027", url: "https://www.aicrowd.com/challenges/Example_2027",
    });
    for (const bad of [
      "http://www.aicrowd.com/challenges/example",
      "https://evil.example.com/challenges/example",
      "https://www.aicrowd.com/challenges/../x",
      "https://www.aicrowd.com/challenges/example/leaderboards",
      "https://user:pass@www.aicrowd.com/challenges/example",
      "/challenges/",
    ]) {
      expect(() => identity(bad)).toThrow(/aicrowd/);
    }
  });
});

describe("aicrowd pages", () => {
  it("reads every running non-completed card, keeps titles separate from overlay badges, and ends on an empty page", async () => {
    const f = serving({ [pageUrl(1)]: fixture("list-page-1.html"), [pageUrl(2)]: fixture("list-empty.html") });
    const got = await aicrowdConnector(f);
    expect(f.urls).toEqual([pageUrl(1), pageUrl(2)]);
    expect([got.seen, got.truncated, got.rejected, got.examined]).toEqual([3, false, 0, 3]);
    expect(got.listings.every(got.sourceKept)).toBe(true);
    expect(got.listings.map((l) => ({
      id: l.external_id, title: l.title, company: l.company, budget_max: l.budget_max, currency: l.currency,
      prize_text: l.prize_text, deadline: l.deadline, online: l.online, invite_only: l.invite_only, hackathon: l.hackathon,
    }))).toEqual([
      {
        id: "example-vision-2027", title: "Example Vision Challenge 2027", company: "Example Org, Example Lab",
        budget_max: 20000, currency: "USD", prize_text: "USD 20,000 Prize Money; Misc Prizes : USD 5,000 Compute Credits",
        deadline: { kind: "instant", at: "2027-06-17T06:17:00.000Z" }, online: null, invite_only: null, hackathon: null,
      },
      {
        id: "example-benchmark-2027", title: "Example Benchmark 2027", company: null,
        budget_max: null, currency: null, prize_text: null,
        deadline: null, online: null, invite_only: null, hackathon: null,
      },
      {
        id: "example-post-challenge-2027", title: "Example Post Challenge 2027", company: "Example University",
        budget_max: null, currency: null, prize_text: "1 x € 1500, 1 x € 500 Prize Money; 3 Authorship/Co-Authorship",
        deadline: { kind: "instant", at: "2028-09-01T14:09:00.000Z" }, online: null, invite_only: null, hackathon: null,
      },
    ]);
    expect(got.listings[0].extra).toEqual({ round: "Round 1: 181 days left", tags: ["#llm"] });
  });

  it("refuses a page missing the list layout sentinel or a card with no status badge", async () => {
    expect(() => parseList("<html><body>maintenance</body></html>")).toThrow(/layout/);
    const noBadge = fixture("list-page-1.html").replace('<span class="badge badge-success">: Completed</span>', "");
    await expect(scan(serving({ [pageUrl(1)]: noBadge }))).rejects.toThrow(/states no status/);
  });

  it("stops at MAX_PAGES and marks the read truncated", async () => {
    const pages: Record<string, string> = {};
    for (let p = 1; p <= MAX_PAGES + 1; p++) {
      pages[pageUrl(p)] = fixture("list-page-1.html").replaceAll("example-", `p${p}-example-`);
    }
    const f = serving(pages);
    const got = await scan(f);
    expect([f.urls.length, AICROWD_SETTINGS.maxRequestsPerRun, got.truncated]).toEqual([MAX_PAGES, MAX_PAGES, true]);
  });

  it("keeps a challenge shown twice across pages once and marks the read not complete", async () => {
    const f = serving({
      [pageUrl(1)]: fixture("list-page-1.html"),
      [pageUrl(2)]: fixture("list-page-1.html"),
      [pageUrl(3)]: fixture("list-empty.html"),
    });
    const got = await scan(f);
    expect([got.listings.length, got.truncated]).toEqual([3, true]);
  });

  it("sets aside one open card without a valid identity or title and keeps the others", async () => {
    const bad = fixture("list-page-1.html").replace(
      'href="/challenges/example-benchmark-2027">Example Benchmark 2027</a>',
      'href="/challenges/example-benchmark-2027">   </a>',
    );
    const got = await scan(serving({ [pageUrl(1)]: bad, [pageUrl(2)]: fixture("list-empty.html") }));
    expect([got.listings.map((l) => l.external_id), got.rejected, got.examined]).toEqual([
      ["example-vision-2027", "example-post-challenge-2027"], 1, 3,
    ]);
  });

  it("an empty first page reads nothing and is not truncated", async () => {
    expect(await scan(serving({ [pageUrl(1)]: fixture("list-empty.html") }))).toMatchObject({
      seen: 0, listings: [], truncated: false, rejected: 0, examined: 0,
    });
  });

  it("honors robots.txt Crawl-delay: 10 in catalog settings", () => {
    expect(AICROWD_SETTINGS.minIntervalMs).toBeGreaterThanOrEqual(10_000);
    expect(AICROWD_SETTINGS.maxRequestsPerRun).toBe(MAX_PAGES);
  });
});

describe("aicrowd through intake", () => {
  let db: PgDb, close: () => Promise<void>;
  beforeAll(async () => ({ db, close } = await freshPg()));
  afterAll(async () => close());
  beforeEach(async () => db.execute(sql`truncate listings cascade`));
  const NOW = new Date("2026-12-17T07:00:00Z");

  it("stores running challenges, unknown fields as null, and inserts no rows on a second read", async () => {
    const site = { [pageUrl(1)]: fixture("list-page-1.html"), [pageUrl(2)]: fixture("list-empty.html") };
    const first = await collectSource(db, "aicrowd", NOW, serving(site));
    expect(first.intake).toEqual({ inserted: 3, updated: 0, unchanged: 0, versioned: 0 });
    expect(await listingBy(db, "aicrowd", "example-vision-2027")).toMatchObject({
      opportunityType: "contest", budgetMax: 20000, currency: "USD", deadlineKind: "instant",
      online: null, inviteOnly: null, hackathon: null,
    });
    expect(await listingBy(db, "aicrowd", "example-benchmark-2027")).toMatchObject({
      budgetMax: null, currency: null, prizeText: null, deadlineKind: null, deadlineAt: null, company: null, hardExcluded: false,
    });
    const second = await collectSource(db, "aicrowd", new Date(NOW.getTime() + 86_400_000), serving(site));
    expect(second.intake).toEqual({ inserted: 0, updated: 0, unchanged: 3, versioned: 0 });
  });

  it("marks a challenge gone when a complete read no longer lists it, and not when the read was truncated", async () => {
    await collectSource(db, "aicrowd", NOW, serving({
      [pageUrl(1)]: fixture("list-page-1.html"),
      [pageUrl(2)]: fixture("list-empty.html"),
    }));
    // Truncated read (duplicate across pages, missing example-vision-2027): goneAt stays null.
    const withoutVision = fixture("list-page-1.html").replace("example-vision-2027", "example-other-2027").replace("example-vision-2027", "example-other-2027");
    await collectSource(db, "aicrowd", NOW, serving({
      [pageUrl(1)]: withoutVision,
      [pageUrl(2)]: withoutVision,
      [pageUrl(3)]: fixture("list-empty.html"),
    }));
    expect((await listingBy(db, "aicrowd", "example-vision-2027"))?.goneAt).toBeNull();
    // Complete read without example-vision-2027 (still listing another challenge): goneAt is set on the vanished one.
    await collectSource(db, "aicrowd", NOW, serving({
      [pageUrl(1)]: withoutVision,
      [pageUrl(2)]: fixture("list-empty.html"),
    }));
    expect((await listingBy(db, "aicrowd", "example-vision-2027"))?.goneAt).toEqual(NOW);
  });
});
