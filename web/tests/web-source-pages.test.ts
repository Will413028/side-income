import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { handleUnstopPages } from "@/app/_lib/source-pages";
import type { PgDb } from "@/db/pg/client";
import { runs, runSources } from "@/db/pg/schema";
import { listingBy } from "@/modules/listings/public";
import { MAX_PAYLOAD_BYTES } from "@/services/replay-fetcher";
import { freshPg } from "./helpers/pg";

const NOW = new Date("2026-12-20T00:00:00Z");
const PAGE = "https://unstop.com/api/public/opportunity/search-result?opportunity=hackathons&oppstatus=open&per_page=100&page=1";
const hackathon = (id: number) => ({
  id, title: `Example Hackathon ${id}`, type: "hackathons", status: "LIVE", regn_open: 1, region: "online", visibility: "public",
  public_url: `hackathons/example-hackathon-${id}`, end_date: "2026-12-28T00:00:00+05:30", isPaid: false, organisation: { name: "Example Org" }, prizes: [],
  address_with_country_logo: { city: "", state: "", country: null }, regnRequirements: { end_regn_dt: null, min_team_size: 1, max_team_size: 4, eligibility: null }, filters: [],
});
const payload = (items: unknown[], source = "unstop") =>
  JSON.stringify({ source, pages: { [PAGE]: JSON.stringify({ data: { current_page: 1, last_page: 1, per_page: 100, total: items.length, data: items } }) } });

let db: PgDb, close: () => Promise<void>;
beforeAll(async () => ({ db, close } = await freshPg()));
afterAll(async () => close());
beforeEach(async () => {
  await db.execute(sql`truncate runs, listings cascade`);
  await db.insert(runs).values({ localDate: "2026-12-20", status: "succeeded" });
});
const recorded = () => db.select().from(runSources);

const post = (body: string, headers: Record<string, string> = {}, deps = { db: () => db, now: () => NOW }) =>
  handleUnstopPages(new Request("http://app.test/sources/unstop/pages", { method: "POST", body, headers: { "content-type": "application/json", ...headers } }), deps);

it("stores the posted pages and answers with counts only", async () => {
  const response = await post(payload([hackathon(1), hackathon(2)]));
  expect([response.status, response.headers.get("cache-control")]).toEqual([200, "no-store"]);
  expect(await response.json()).toEqual({ source: "unstop", seen: 2, examined: 2, rejected: 0, truncated: false, stored: 2, requests: 1, intake: { inserted: 2, updated: 0, unchanged: 0, versioned: 0 } });
  expect(await listingBy(db, "unstop", "1")).toMatchObject({ lastSeenAt: NOW });
  expect(await recorded()).toMatchObject([{ source: "unstop", status: "ok", reason: null, counts: { seen: 2, stored: 2, inserted: 2 }, finishedAt: NOW }]);
});

it("refuses every request a browser page sends, whatever its origin", async () => {
  for (const headers of [{ origin: "https://evil.test" }, { origin: "http://app.test" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[])
    expect((await post(payload([hackathon(1)]), headers)).status).toBe(403);
  expect(await listingBy(db, "unstop", "1")).toBeNull();
});

it("refuses another content type, an oversize body and a payload that is not Unstop's", async () => {
  expect((await post(payload([hackathon(1)]), { "content-type": "text/plain" })).status).toBe(415);
  expect((await post("{}", { "content-length": String(MAX_PAYLOAD_BYTES + 1) })).status).toBe(413);
  expect((await post(" ".repeat(MAX_PAYLOAD_BYTES + 1))).status).toBe(413);
  for (const body of ["", "{}", payload([hackathon(1)], "devpost")]) expect((await post(body)).status).toBe(400);
  expect(await listingBy(db, "unstop", "1")).toBeNull();
});

it("says the read failed, without the content, when the pages are not what the source answers", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const response = await post(JSON.stringify({ source: "unstop", pages: { [PAGE]: "<html>secret title</html>" } }));
  expect(response.status).toBe(422);
  expect(JSON.stringify([await response.text(), log.mock.calls])).not.toContain("secret title");
  expect(await recorded()).toMatchObject([{ source: "unstop", status: "failed", reason: "bad_payload" }]);
  expect((await post(payload([hackathon(1)]), {}, { db: () => { throw new Error("DATABASE_URL must be set"); }, now: () => NOW })).status).toBe(500);
  log.mockRestore();
});

it("keeps the day's successful read on record when a later post fails", async () => {
  await post(payload([hackathon(1)]));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  expect((await post(JSON.stringify({ source: "unstop", pages: { [PAGE]: "<html></html>" } }))).status).toBe(422);
  log.mockRestore();
  expect(await recorded()).toMatchObject([{ status: "ok", counts: { stored: 1 } }]);
});

it("answers that the pages were stored when only the record of it cannot be written", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await db.execute(sql`alter table run_sources rename to run_sources_away`);
  try {
    expect((await post(payload([hackathon(1)]))).status).toBe(200);
  } finally {
    await db.execute(sql`alter table run_sources_away rename to run_sources`);
  }
  expect(log.mock.calls).toEqual([["external read not recorded: unstop"]]);
  log.mockRestore();
  expect(await listingBy(db, "unstop", "1")).not.toBeNull();
});
