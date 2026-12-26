import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgDb } from "@/db/pg/client";
import { listingBy } from "@/modules/listings/public";
import { FetchError, type Fetcher } from "@/platform/fetch";
import {
  ingestSourceFromPages,
  MAX_RECORDED_PAGES,
  parseRecordedPages,
  recordSourcePages,
  replayFetcher,
} from "./replay-fetcher";
import { freshPg } from "../../tests/helpers/pg";

const pageUrl = (page: number) =>
  `https://unstop.com/api/public/opportunity/search-result?opportunity=hackathons&oppstatus=open&per_page=100&page=${page}`;

const hackathon = (id: number) => ({
  id,
  title: `Example Hackathon ${id}`,
  type: "hackathons",
  status: "LIVE",
  regn_open: 1,
  region: "online",
  visibility: "public",
  public_url: `hackathons/example-hackathon-${id}`,
  end_date: "2026-12-28T00:00:00+05:30",
  isPaid: false,
  organisation: { name: "Example Org" },
  prizes: [],
  address_with_country_logo: { city: "", state: "", country: null },
  regnRequirements: { end_regn_dt: null, min_team_size: 1, max_team_size: 4, eligibility: null },
  filters: [],
});

const apiJson = (all: unknown[]) =>
  JSON.stringify({ data: { current_page: 1, last_page: 1, per_page: 100, total: all.length, data: all } });

const serving = (pages: Record<string, string>): Fetcher => {
  let requests = 0;
  return {
    get requests() {
      return requests;
    },
    async get({ url }) {
      requests++;
      if (!Object.hasOwn(pages, url)) throw new FetchError("network", "unknown url");
      return { status: 200, body: new TextEncoder().encode(pages[url]), tier: "plain" };
    },
  };
};

describe("parseRecordedPages", () => {
  it("accepts a valid { source, pages } payload", () => {
    const pages = parseRecordedPages(JSON.stringify({ source: "unstop", pages: { [pageUrl(1)]: "{}" } }), "unstop");
    expect(Object.getPrototypeOf(pages)).toBeNull();
    expect(pages[pageUrl(1)]).toBe("{}");
  });

  it("refuses malformed payloads, mismatched source, empty pages, bad URLs, too many pages, and prototype keys", () => {
    const tooMany = Object.fromEntries(Array.from({ length: MAX_RECORDED_PAGES + 1 }, (_, i) => [`https://example.com/${i}`, "{}"]));
    const badPayloads = [
      "{",
      "[]",
      JSON.stringify({ source: "devpost", pages: { [pageUrl(1)]: "{}" } }),
      JSON.stringify({ source: "unstop", pages: {} }),
      JSON.stringify({ source: "unstop", pages: [] }),
      JSON.stringify({ source: "unstop", pages: { [pageUrl(1)]: 123 } }),
      JSON.stringify({ source: "unstop", pages: { "ftp://example.com/1": "{}" } }),
      JSON.stringify({ source: "unstop", pages: tooMany }),
      '{"source":"unstop","pages":{"__proto__":"{}","https://example.com/1":"{}"}}',
      JSON.stringify({ source: "unstop", pages: { constructor: "{}" } }),
      JSON.stringify({ source: "unstop", pages: { toString: "{}" } }),
    ];
    for (const raw of badPayloads) {
      expect(() => parseRecordedPages(raw, "unstop")).toThrow();
    }
  });
});

describe("replayFetcher", () => {
  it("serves recorded UTF-8 bytes, counts requests, and enforces missing URL, size cap, and request cap", async () => {
    const url1 = "https://example.com/1";
    const url2 = "https://example.com/2";
    const f = replayFetcher({ [url1]: "hello", [url2]: "world!" }, { maxTier: "plain", maxRequestsPerRun: 3 });

    const r1 = await f.get({ url: url1, maxBytes: 100, timeoutMs: 1000 });
    expect([r1.status, r1.tier, new TextDecoder().decode(r1.body), f.requests]).toEqual([200, "plain", "hello", 1]);

    await expect(f.get({ url: "https://example.com/missing", maxBytes: 100, timeoutMs: 1000 })).rejects.toMatchObject({ kind: "network" });
    await expect(f.get({ url: url2, maxBytes: 5, timeoutMs: 1000 })).rejects.toMatchObject({ kind: "too_large" });
    await expect(f.get({ url: url1, maxBytes: 100, timeoutMs: 1000 })).rejects.toMatchObject({ kind: "request_limit" });
  });
});

describe("recordSourcePages and ingestSourceFromPages", () => {
  let db: PgDb, close: () => Promise<void>;
  beforeAll(async () => ({ db, close } = await freshPg()));
  afterAll(async () => close());
  beforeEach(async () => db.execute(sql`truncate listings cascade`));
  const NOW = new Date("2026-12-17T13:30:00Z");

  it("refuses mail sources", async () => {
    await expect(recordSourcePages("linkedin")).rejects.toThrow(/mail/);
    await expect(ingestSourceFromPages(db, "linkedin", { "https://example.com/1": "{}" }, NOW)).rejects.toThrow(/mail/);
  });

  it("records unstop pages and replays them into disabled unstop intake idempotently with gone_at tracking", async () => {
    const raw1 = apiJson([hackathon(1), hackathon(2)]);
    const recorded = await recordSourcePages("unstop", serving({ [pageUrl(1)]: raw1 }));
    expect([recorded.source, recorded.seen, recorded.rejected, recorded.truncated, recorded.requests]).toEqual(["unstop", 2, 0, false, 1]);

    const parsed = parseRecordedPages(JSON.stringify({ source: recorded.source, pages: recorded.pages }), "unstop");
    const first = await ingestSourceFromPages(db, "unstop", parsed, NOW);
    expect(first.intake).toEqual({ inserted: 2, updated: 0, unchanged: 0, versioned: 0 });
    expect((await listingBy(db, "unstop", "1"))?.goneAt).toBeNull();

    const second = await ingestSourceFromPages(db, "unstop", parsed, new Date(NOW.getTime() + 86_400_000));
    expect(second.intake).toEqual({ inserted: 0, updated: 0, unchanged: 2, versioned: 0 });

    const truncatedRecorded = await recordSourcePages("unstop", serving({ [pageUrl(1)]: apiJson([hackathon(1), hackathon(1)]) }));
    expect(truncatedRecorded.truncated).toBe(true);
    await ingestSourceFromPages(db, "unstop", truncatedRecorded.pages, NOW);
    expect((await listingBy(db, "unstop", "2"))?.goneAt).toBeNull();

    const completeWithout2 = await recordSourcePages("unstop", serving({ [pageUrl(1)]: apiJson([hackathon(1)]) }));
    await ingestSourceFromPages(db, "unstop", completeWithout2.pages, NOW);
    expect((await listingBy(db, "unstop", "2"))?.goneAt).toEqual(NOW);
  });
});
