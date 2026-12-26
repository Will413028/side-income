import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgDb } from "@/db/pg/client";
import { listingBy } from "@/modules/listings/public";
import { FetchError, type Fetcher } from "@/platform/fetch";
import { collectSource } from "@/services/collect";
import { BUDGET_MS, CODABENCH_SETTINGS, codabenchConnector, deadlineOf, detailUrl, hasReward, MAX_DETAILS, MAX_PAGES, normalize, pageUrl, parsePage } from ".";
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

let db: PgDb, close: () => Promise<void>;
beforeAll(async () => ({ db, close } = await freshPg()));
afterAll(async () => close());
beforeEach(async () => db.execute(sql`truncate listings cascade`));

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
  it("reads every page, and the details of the entries with a reward only, however old", async () => {
    const f = serving({
      [pageUrl(1)]: list([entry(9), entry(8, { reward: "" }), entry(7, { reward: "0" })], "next"),
      [pageUrl(2)]: list([entry(6, { created_when: "2026-06-01T00:00:00Z" }), entry(5, { created_when: "2023-04-01T00:00:00Z" })]),
      [detailUrl(9)]: detail(9), [detailUrl(6)]: detail(6), [detailUrl(5)]: detail(5),
    });
    const got = await codabenchConnector(f, NOW);
    expect(f.urls).toEqual([pageUrl(1), pageUrl(2), detailUrl(9), detailUrl(6), detailUrl(5)]);
    expect([got.seen, got.listings.map((l) => l.external_id), got.rejected, got.truncated]).toEqual([3, ["9", "6", "5"], 0, false]);
  });

  it("reads a competition that shifted onto the next page once", async () => {
    const f = serving({ [pageUrl(1)]: list([entry(9)], "next"), [pageUrl(2)]: list([entry(9)]), [detailUrl(9)]: detail(9) });
    expect((await codabenchConnector(f, NOW)).seen).toBe(1);
    expect(f.urls.filter((u) => u === detailUrl(9))).toHaveLength(1);
  });

  it("sets aside an entry without an id or a reward field and a detail that fails, and keeps the rest", async () => {
    const got = await codabenchConnector(serving({
      [pageUrl(1)]: list([entry(9), entry(8), entry(7), entry(0), entry(6, { reward: 5 }), entry(4, { reward: null })]),
      [detailUrl(9)]: detail(9), [detailUrl(8)]: new FetchError("http_status", "HTTP 404", 404), [detailUrl(7)]: detail(7),
    }), NOW);
    expect([got.listings.map((l) => l.external_id), got.rejected, got.examined]).toEqual([["9", "7"], 3, 9]);
  });

  it("fails the run when the list is empty or most of its entries lost a field", async () => {
    await expect(codabenchConnector(serving({ [pageUrl(1)]: list([]) }), NOW)).rejects.toThrow(/no competitions/);
    const { reward: _gone, ...renamed } = entry(9);
    await expect(codabenchConnector(serving({ [pageUrl(1)]: list([renamed, { ...renamed, id: 8 }, entry(7)]), [detailUrl(7)]: detail(7) }), NOW)).rejects.toThrow(/2 of 3 list entries/);
  });

  it("fails the run when most details are refused, however many list entries were fine", async () => {
    const plain = Array.from({ length: 20 }, (_, i) => entry(100 + i, { reward: "" }));
    await expect(codabenchConnector(serving({ [pageUrl(1)]: list([entry(9), entry(8), entry(7), ...plain]), [detailUrl(9)]: detail(9), [detailUrl(8)]: detail(1), [detailUrl(7)]: detail(1) }), NOW)).rejects.toThrow(/2 of 3 details/);
  });

  it("keeps the good contests when a few list entries are bad and few state a reward", async () => {
    const plain = Array.from({ length: 20 }, (_, i) => entry(100 + i, { reward: "" }));
    const got = await collectSource(db, "codabench", NOW, serving({ [pageUrl(1)]: list([entry(9), entry(0), entry(-1), entry(1.5), ...plain]), [detailUrl(9)]: detail(9) }));
    expect([got.stored, got.rejected]).toEqual([1, 3]);
  });

  it("asks again when the site stalls, for a list page and a detail, and gives a detail up after three tries", async () => {
    const pages: Record<string, Page> = { [pageUrl(1)]: list([entry(9), entry(8), entry(7)]), [detailUrl(9)]: detail(9), [detailUrl(8)]: detail(8), [detailUrl(7)]: detail(7) };
    const stalls = new Map([[pageUrl(1), 1], [detailUrl(9), 2], [detailUrl(8), 3]]);
    const inner = serving(pages), urls: string[] = [];
    const f: Fetcher = { requests: 0, async get(req) {
      urls.push(req.url);
      const left = stalls.get(req.url) ?? 0;
      if (left > 0) { stalls.set(req.url, left - 1); throw new FetchError("timeout", "stalled"); }
      return inner.get(req);
    } };
    const got = await codabenchConnector(f, NOW);
    expect([got.listings.map((l) => l.external_id), got.rejected]).toEqual([["9", "7"], 1]);
    expect([pageUrl(1), detailUrl(9), detailUrl(8)].map((u) => urls.filter((x) => x === u).length)).toEqual([2, 3, 3]);
  });

  it("stops at its time budget, keeps what it read and says so; a list it cannot finish in time fails the run", async () => {
    const site = { [pageUrl(1)]: list([entry(9), entry(8), entry(7)]), [detailUrl(9)]: detail(9), [detailUrl(8)]: detail(8), [detailUrl(7)]: detail(7) };
    const times = (...at: number[]) => () => at.shift() ?? BUDGET_MS + 1;
    const got = await codabenchConnector(serving(site), NOW, times(0, 0, 1));
    expect([got.listings.map((l) => l.external_id), got.truncated, got.present]).toEqual([["9"], true, ["9", "8", "7"]]);
    await expect(codabenchConnector(serving(site), NOW, times(0))).rejects.toMatchObject({ kind: "request_limit", transient: false });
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
    expect([f.urls.length, CODABENCH_SETTINGS.maxRequestsPerRun]).toEqual([MAX_PAGES, 3 * (MAX_PAGES + MAX_DETAILS)]);
  });
});

describe("codabench through intake", () => {
  it("marks a competition gone once it leaves the public list", async () => {
    await collectSource(db, "codabench", NOW, serving({ [pageUrl(1)]: list([entry(9), entry(8)]), [detailUrl(9)]: detail(9), [detailUrl(8)]: detail(8) }));
    await collectSource(db, "codabench", NOW, serving({ [pageUrl(1)]: list([entry(8)]), [detailUrl(8)]: detail(8) }));
    expect((await listingBy(db, "codabench", "9"))?.goneAt).not.toBeNull();
    expect((await listingBy(db, "codabench", "8"))?.goneAt).toBeNull();
  });

  it("keeps a competition still on the list whose detail fails, and still marks the withdrawn one gone", async () => {
    const later = new Date(NOW.getTime() + 86_400_000);
    await collectSource(db, "codabench", NOW, serving({ [pageUrl(1)]: list([entry(9), entry(8), entry(7)]), ...Object.fromEntries([9, 8, 7].map((i) => [detailUrl(i), detail(i)])) }));
    await collectSource(db, "codabench", later, serving({ [pageUrl(1)]: list([entry(8), entry(7)]), [detailUrl(8)]: new FetchError("http_status", "HTTP 500", 500), [detailUrl(7)]: detail(7) }));
    expect(await listingBy(db, "codabench", "9")).toMatchObject({ goneAt: later, lastSeenAt: NOW });
    expect(await listingBy(db, "codabench", "8")).toMatchObject({ goneAt: null, lastSeenAt: later, deadlineKind: "instant" });
  });

  it("marks nothing gone when a list entry was refused: it may be the missing one", async () => {
    await collectSource(db, "codabench", NOW, serving({ [pageUrl(1)]: list([entry(9), entry(8)]), [detailUrl(9)]: detail(9), [detailUrl(8)]: detail(8) }));
    await collectSource(db, "codabench", NOW, serving({ [pageUrl(1)]: list([entry(8), entry(0), entry(7, { reward: "" })]), [detailUrl(8)]: detail(8) }));
    expect((await listingBy(db, "codabench", "9"))?.goneAt).toBeNull();
  });

  it("stores a contest, and a second read inserts no rows", async () => {
    const site = () => serving({ [pageUrl(1)]: list([entry(9)]), [detailUrl(9)]: detail(9) });
    expect((await collectSource(db, "codabench", NOW, site())).intake).toEqual({ inserted: 1, updated: 0, unchanged: 0, versioned: 0 });
    expect(await listingBy(db, "codabench", "9")).toMatchObject({ opportunityType: "contest", prizeText: "$1,000", deadlineKind: "instant" });
    expect((await collectSource(db, "codabench", new Date(NOW.getTime() + 86_400_000), site())).intake).toEqual({ inserted: 0, updated: 0, unchanged: 1, versioned: 0 });
  });
});
