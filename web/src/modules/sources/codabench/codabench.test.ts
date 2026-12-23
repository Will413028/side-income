import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgDb } from "@/db/pg/client";
import { listingBy } from "@/modules/listings/public";
import { FetchError, type Fetcher } from "@/platform/fetch";
import { collectSource } from "@/services/collect";
import { CODABENCH_SETTINGS, codabenchConnector, deadlineOf, detailUrl, hasReward, MAX_DETAILS, MAX_PAGES, normalize, pageUrl, parsePage } from ".";
import { freshPg } from "../../../../tests/helpers/pg";

// Opportunity types plan step 6g-1. Synthetic competitions shaped on the fields measured 2026-12-23
// (docs/plans/2026-11-20-opportunity-types/sources.md); no captured page.

const NOW = new Date("2026-12-24T01:00:00Z");
type Page = Record<string, unknown> | FetchError;
const serving = (pages: Record<string, Page>): Fetcher & { urls: string[] } => {
  const urls: string[] = [];
  return {
    urls,
    get requests() {
      return urls.length;
    },
    async get({ url }) {
      urls.push(url);
      const page = pages[url] ?? new FetchError("network", "unknown url");
      if (page instanceof FetchError) throw page;
      return { status: 200, body: new TextEncoder().encode(JSON.stringify(page)), tier: "plain" };
    },
  };
};
const entry = (id: number, changes: Record<string, unknown> = {}) => ({ id, title: `Example Challenge ${id}`, created_when: "2026-12-01T08:00:00.123456Z", reward: "$1,000", ...changes });
const phase = (end: string | null) => ({ start: "2026-12-01T00:00:00Z", end, status: "Current" });
const detail = (id: number, changes: Record<string, unknown> = {}) => ({ ...entry(id), published: true, owner_display_name: "Example Lab", description: "Synthetic.", phases: [phase("2027-01-05T23:59:00Z"), phase("2027-02-01T12:00:00Z")], ...changes });
const list = (results: unknown[], next: string | null = null) => ({ count: results.length, next, previous: null, results });

describe("codabench readers", () => {
  it("counts a stated reward, and not an empty one or a stated nothing", () => {
    expect(["$500 (AUD)", "TBA", "Certificates of Excellence"].map(hasReward)).toEqual([true, true, true]);
    expect([null, undefined, "", "  ", "0", "$0", "None", "n/a", 5].map(hasReward)).toEqual(Array(9).fill(false));
  });

  it("takes the latest phase end as the deadline, whatever the phases' order", () => {
    const at = { kind: "instant", at: "2027-02-01T12:00:00.000Z" };
    expect(deadlineOf([phase("2027-01-05T23:59:00Z"), phase("2027-02-01T12:00:00Z")])).toEqual(at);
    expect(deadlineOf([phase("2027-02-01T20:00:00+08:00"), phase("2027-01-05T23:59:00Z")])).toEqual(at);
  });

  it("keeps the deadline unknown when a phase has no readable end, or there is no phase", () => {
    for (const phases of [[phase("2027-01-05T23:59:00Z"), phase(null)], [phase("2027-01-05T23:59:00")], [{}], [], undefined]) expect(deadlineOf(phases)).toBeNull();
  });

  it("writes the contest with its reward as text and no guessed amount", () => {
    expect(normalize(detail(101), 101)).toMatchObject({
      opportunity_type: "contest", external_id: "101", title: "Example Challenge 101", company: "Example Lab", url: "https://www.codabench.org/competitions/101/",
      prize_text: "$1,000", budget_max: null, currency: null, online: null, invite_only: null, deadline: { kind: "instant", at: "2027-02-01T12:00:00.000Z" },
    });
  });

  it("refuses a detail that is another competition, unpublished or without a title", () => {
    for (const d of [detail(102), detail(101, { published: false }), detail(101, { title: " " }), []]) expect(() => normalize(d, 101)).toThrow(/codabench/);
  });

  it("refuses a page that is not the API's envelope", () => {
    for (const t of ["<html>", "[]", '{"results":{}}', '{"results":[]}']) expect(() => parsePage(new TextEncoder().encode(t))).toThrow(/codabench/);
  });
});

describe("codabench scan", () => {
  it("reads the details of recent entries with a reward only, and stops at the first page older than the window", async () => {
    const f = serving({
      [pageUrl(1)]: list([entry(9), entry(8, { reward: "" }), entry(7, { reward: "0" })], "next"),
      [pageUrl(2)]: list([entry(6, { created_when: "2026-06-01T00:00:00Z" }), entry(5, { created_when: "2026-04-01T00:00:00Z" })], "next"),
      [detailUrl(9)]: detail(9), [detailUrl(6)]: detail(6),
    });
    const got = await codabenchConnector(f, NOW);
    expect(f.urls).toEqual([pageUrl(1), pageUrl(2), detailUrl(9), detailUrl(6)]);
    expect([got.seen, got.listings.map((l) => l.external_id), got.rejected, got.examined, got.truncated]).toEqual([2, ["9", "6"], 0, 2, false]);
  });

  it("reads a competition that shifted onto the next page once", async () => {
    const f = serving({ [pageUrl(1)]: list([entry(9)], "next"), [pageUrl(2)]: list([entry(9)]), [detailUrl(9)]: detail(9) });
    expect((await codabenchConnector(f, NOW)).seen).toBe(1);
    expect(f.urls.filter((u) => u === detailUrl(9))).toHaveLength(1);
  });

  it("sets aside an entry without an id or date and a detail that fails, and keeps the rest", async () => {
    const got = await codabenchConnector(serving({
      [pageUrl(1)]: list([entry(9), entry(8), entry(7), entry(0), entry(6, { created_when: "soon" })]),
      [detailUrl(9)]: detail(9), [detailUrl(8)]: new FetchError("http_status", "HTTP 404", 404), [detailUrl(7)]: detail(7),
    }), NOW);
    expect([got.listings.map((l) => l.external_id), got.rejected, got.examined]).toEqual([["9", "7"], 3, 5]);
  });

  it("fails the run when the site refuses a detail", async () => {
    await expect(codabenchConnector(serving({ [pageUrl(1)]: list([entry(9)]), [detailUrl(9)]: new FetchError("http_status", "HTTP 403", 403) }), NOW)).rejects.toThrow(/403/);
  });

  it("is truncated past the detail cap and past the page cap", async () => {
    const ids = Array.from({ length: MAX_DETAILS + 1 }, (_, i) => 1000 + i);
    const many = await codabenchConnector(serving({ [pageUrl(1)]: list(ids.map((i) => entry(i))), ...Object.fromEntries(ids.map((i) => [detailUrl(i), detail(i)])) }), NOW);
    expect([many.listings.length, many.truncated]).toEqual([MAX_DETAILS, true]);
    const pages = Object.fromEntries(Array.from({ length: MAX_PAGES }, (_, i) => [pageUrl(i + 1), list([entry(i + 1, { reward: "" })], "next")]));
    const f = serving(pages);
    expect((await codabenchConnector(f, NOW)).truncated).toBe(true);
    expect([f.urls.length, CODABENCH_SETTINGS.maxRequestsPerRun]).toEqual([MAX_PAGES, MAX_PAGES + MAX_DETAILS]);
  });
});

describe("codabench through intake", () => {
  let db: PgDb, close: () => Promise<void>;
  beforeAll(async () => ({ db, close } = await freshPg()));
  afterAll(async () => close());
  beforeEach(async () => db.execute(sql`truncate listings cascade`));

  it("stores a contest, and a second read inserts no rows", async () => {
    const site = () => serving({ [pageUrl(1)]: list([entry(9)]), [detailUrl(9)]: detail(9) });
    expect((await collectSource(db, "codabench", NOW, site())).intake).toEqual({ inserted: 1, updated: 0, unchanged: 0, versioned: 0 });
    expect(await listingBy(db, "codabench", "9")).toMatchObject({ opportunityType: "contest", prizeText: "$1,000", deadlineKind: "instant" });
    expect((await collectSource(db, "codabench", new Date(NOW.getTime() + 86_400_000), site())).intake).toEqual({ inserted: 0, updated: 0, unchanged: 1, versioned: 0 });
  });
});
