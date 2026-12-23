import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgDb } from "@/db/pg/client";
import { listingBy } from "@/modules/listings/public";
import { FetchError, type Fetcher } from "@/platform/fetch";
import { collectSource } from "@/services/collect";
import { BHUNTR_SETTINGS, bhuntrConnector, idOf, LIST_WAIT, LIST_URL, MAX_DETAILS, organiserOf, periodEnd, prizeOf, scan } from ".";
import { freshPg } from "../../../../tests/helpers/pg";

// Opportunity types plan step 6c-1. fixtures/ is the connector's ground truth: synthetic pages shaped on the
// rendered list page measured on the VM 2026-11-22 and the detail pages measured 2026-12-23 (no captured page).

const fixture = (f: string) => readFileSync(path.join(import.meta.dirname, "fixtures", f), "utf8");
const detailUrl = (id: string) => `https://bhuntr.com/tw/competitions/${id}`;

const serving = (pages: Record<string, string>): Fetcher & { urls: string[] } => {
  const urls: string[] = [];
  return {
    urls,
    get requests() {
      return urls.length;
    },
    async get({ url, waitFor }) {
      urls.push(url);
      if (!Object.hasOwn(pages, url)) throw new FetchError("network", "unknown url");
      // The render service answers 422 when an awaited text is not on the page (the 2026-12-19 failure).
      if (waitFor?.startsWith("text=") && !pages[url].includes(waitFor.slice(5))) throw new FetchError("browser_tier", "waitFor selector never appeared", 422);
      return { status: 200, body: new TextEncoder().encode(pages[url]), tier: "browser" };
    },
  };
};
/** A detail page whose JSON-LD WebPage is about these events: [name after the title, endDate]. */
const about = (...events: [string, string?][]) => `<script type="application/ld+json">${JSON.stringify({ "@graph": [{ "@type": "WebPage", about: events.map(([name, endDate]) => ({ "@type": "Event", name: `範例 · ${name}`, endDate })) }] })}</script>`;
const site = (list = fixture("list.html"), detail = fixture("detail.html")) => ({
  [LIST_URL]: list, [detailUrl("aaaaaaaaaaaaaaaaa1")]: detail, [detailUrl("aaaaaaaaaaaaaaaaa2")]: detail,
});

describe("bhuntr readers", () => {
  it("reads the submission period's end as an instant, and no other event's", () => {
    expect(periodEnd(fixture("detail.html"))).toBe("2026-11-30T15:59:00.000Z");
    expect(periodEnd(about(["收件期間", "2026-11-30T23:59:59+08:00"]))).toBe("2026-11-30T15:59:59.000Z");
    expect([about(["投票期間", "2026-12-20T15:59:00Z"]), "no data", '<script type="application/ld+json">not json</script>'].map(periodEnd)).toEqual([undefined, undefined, undefined]);
  });

  it("keeps an end without a zone or that is no real time unknown", () => {
    expect(["2026-11-30T15:59:00", "2026-11-30", "2026-02-30T15:59:00Z", "2026-11-30T25:00:00Z", "soon"].map((end) => periodEnd(about(["收件期間", end])))).toEqual([null, null, null, null, null]);
  });

  it("keeps the end unknown when any category's own end is unreadable: that one may be the latest", () => {
    for (const end of [undefined, "2026-12-15T15:59:00"]) expect(periodEnd(about(["收件期間 · 學生組", "2026-11-30T10:00:00Z"], ["收件期間 · 社會組", end]))).toBeNull();
  });

  it("takes the latest end when each category has its own submission period", () => {
    expect(periodEnd(about(["收件期間 · 學生組", "2026-11-30T10:00:00Z"], ["收件期間 · 社會組", "2026-12-15T15:59:00Z"], ["收件期間 · 幼兒組", "2026-12-01T00:00:00Z"], ["投票期間", "2027-02-01T00:00:00Z"]))).toBe("2026-12-15T15:59:00.000Z");
  });

  it("reads the prize in TWD and keeps other text without an amount", () => {
    expect([prizeOf("1,000,000 TWD"), prizeOf("獎品 TWD"), prizeOf(null)]).toEqual([
      { prize_text: "1,000,000 TWD", budget_max: 1000000, currency: "TWD" }, { prize_text: "獎品 TWD", budget_max: null, currency: null }, { prize_text: null, budget_max: null, currency: null },
    ]);
  });

  it("takes the organiser from the JSON-LD Event and the id from the competition path", () => {
    expect(organiserOf(fixture("detail.html"))).toBe("範例基金會");
    expect(organiserOf("<script type=\"application/ld+json\">not json</script>")).toBeNull();
    expect([idOf("/tw/competitions/aaaaaaaaaaaaaaaaa1"), idOf("/tw/competitions/../../events/abcdef"), idOf("/tw/events/aaaaaaaaaaaaaaaaa1")]).toEqual(["aaaaaaaaaaaaaaaaa1", null, null]);
  });
});

describe("bhuntr pages", () => {
  it("waits for a visible element on the list page: the render service never sees a script as visible", () => {
    expect(LIST_WAIT).not.toMatch(/^\s*(script|meta|link|head|style|template)\b/i);
  });

  it("renders the list, then only the open cards' pages, and keeps their end, organiser and prize", async () => {
    const f = serving(site());
    const got = await bhuntrConnector(f);
    expect(f.urls).toEqual([LIST_URL, detailUrl("aaaaaaaaaaaaaaaaa1"), detailUrl("aaaaaaaaaaaaaaaaa2")]);
    expect([got.seen, got.truncated, got.rejected]).toEqual([2, false, 0]);
    expect(got.listings.map((l) => [l.external_id, l.title, l.company, l.budget_max, l.currency, l.deadline])).toEqual([
      ["aaaaaaaaaaaaaaaaa1", "範例設計獎", "範例基金會", 1000000, "TWD", { kind: "instant", at: "2026-11-30T15:59:00.000Z" }],
      ["aaaaaaaaaaaaaaaaa2", "範例影像競賽", "範例基金會", 500000, "TWD", { kind: "instant", at: "2026-11-30T15:59:00.000Z" }],
    ]);
  });

  it("sets aside an open card whose page has no submission period, and keeps one whose period has no readable end", async () => {
    const got = await scan(serving({ ...site(), [detailUrl("aaaaaaaaaaaaaaaaa2")]: "<html><body>changed</body></html>" }));
    expect([got.listings.map((l) => l.external_id), got.rejected, got.examined]).toEqual([["aaaaaaaaaaaaaaaaa1"], 1, 2]);
    const open = await scan(serving({ ...site(), [detailUrl("aaaaaaaaaaaaaaaaa2")]: about(["收件期間"]) }));
    expect([open.listings.map((l) => [l.external_id, l.deadline === null]), open.rejected]).toEqual([[["aaaaaaaaaaaaaaaaa1", false], ["aaaaaaaaaaaaaaaaa2", true]], 0]);
  });

  it("fails the run when no page read shows its period (the layout or the render changed)", async () => {
    await expect(scan(serving(site(undefined, "<html><body>changed</body></html>")))).rejects.toThrow(/no detail page shows its period/);
  });

  it("fails the run when no card shows a timeline badge", async () => {
    await expect(scan(serving(site(fixture("list.html").replaceAll("bh-timeline-block", "bh-other-block"))))).rejects.toThrow(/timeline badge/);
  });

  it("reads an absolute link with a query as the same id", () => {
    expect(idOf("https://bhuntr.com/tw/competitions/aaaaaaaaaaaaaaaaa1?utm_source=list")).toBe("aaaaaaaaaaaaaaaaa1");
    expect([idOf("https://example.com/tw/competitions/aaaaaaaaaaaaaaaaa1"), idOf("/tw/competitions/aaaa.aaaaaaaa"), idOf("/tw/competitions/AIGCPrize2026")]).toEqual([null, null, "AIGCPrize2026"]);
  });

  it("renders at most MAX_DETAILS pages and marks the read truncated beyond them", async () => {
    const one = fixture("list.html").split('<div class="col-12')[1];
    const ids = Array.from({ length: MAX_DETAILS + 1 }, (_, i) => `bbbbbbbbbbbbbbbb${String(i).padStart(2, "0")}`);
    const list = `<html><body>${ids.map((id) => `<div class="col-12${one.replace("aaaaaaaaaaaaaaaaa1", id)}`).join("")}</body></html>`;
    const pages: Record<string, string> = { [LIST_URL]: list };
    for (const id of ids) pages[detailUrl(id)] = fixture("detail.html");
    const f = serving(pages);
    const got = await scan(f);
    expect([f.urls.length, got.listings.length, got.truncated, BHUNTR_SETTINGS.maxRequestsPerRun]).toEqual([1 + MAX_DETAILS, MAX_DETAILS, true, 1 + MAX_DETAILS]);
  });

  it("sets aside an open card without an id and refuses a list with no cards", async () => {
    const got = await scan(serving(site(fixture("list.html").replace("/tw/competitions/aaaaaaaaaaaaaaaaa2", "/tw/competitions/../../events/abcdef"))));
    expect([got.listings.map((l) => l.external_id), got.rejected, got.examined]).toEqual([["aaaaaaaaaaaaaaaaa1"], 1, 2]);
    await expect(scan(serving({ [LIST_URL]: "<html><body>maintenance</body></html>" }))).rejects.toThrow(/no competition cards/);
  });

  it("fails the run when an open card's page does not render", async () => {
    await expect(scan(serving({ [LIST_URL]: fixture("list.html") }))).rejects.toThrow();
  });
});

describe("bhuntr through intake", () => {
  let db: PgDb, close: () => Promise<void>;
  beforeAll(async () => ({ db, close } = await freshPg()));
  afterAll(async () => close());
  beforeEach(async () => db.execute(sql`truncate listings cascade`));
  const NOW = new Date("2026-11-22T02:00:00Z");

  it("stores both contests with an instant deadline, and a second read inserts no rows", async () => {
    const first = await collectSource(db, "bhuntr", NOW, serving(site()));
    expect(first.intake).toEqual({ inserted: 2, updated: 0, unchanged: 0, versioned: 0 });
    expect(await listingBy(db, "bhuntr", "aaaaaaaaaaaaaaaaa1")).toMatchObject({ opportunityType: "contest", budgetMax: 1000000, currency: "TWD", deadlineKind: "instant", online: null, inviteOnly: null });
    const second = await collectSource(db, "bhuntr", new Date(NOW.getTime() + 86_400_000), serving(site()));
    expect(second.intake).toEqual({ inserted: 0, updated: 0, unchanged: 2, versioned: 0 });
  });

  it("a later read whose page lost its data leaves the stored deadline and organiser alone", async () => {
    await collectSource(db, "bhuntr", NOW, serving(site()));
    const before = await listingBy(db, "bhuntr", "aaaaaaaaaaaaaaaaa2");
    const got = await collectSource(db, "bhuntr", new Date(NOW.getTime() + 86_400_000), serving({ ...site(), [detailUrl("aaaaaaaaaaaaaaaaa2")]: "<html><body>changed</body></html>" }));
    const after = await listingBy(db, "bhuntr", "aaaaaaaaaaaaaaaaa2");
    expect(got.rejected).toBe(1);
    expect(before).toMatchObject({ deadlineKind: "instant", company: "範例基金會" });
    expect(after).toEqual(before);
  });
});
