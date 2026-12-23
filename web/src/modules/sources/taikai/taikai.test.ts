import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgDb } from "@/db/pg/client";
import { listingBy } from "@/modules/listings/public";
import type { Fetcher } from "@/platform/fetch";
import { collectSource } from "@/services/collect";
import { LIST_URL, taikaiConnector } from ".";
import { freshPg } from "../../../../tests/helpers/pg";

// Opportunity types plan step 6g-2. Synthetic list page shaped on the Apollo cache measured 2026-12-23
// (docs/plans/2026-11-20-opportunity-types/sources.md); no captured page.

const NOW = new Date("2026-12-24T01:00:00Z");
const ID = (n: number) => `cexample${String(n).padStart(17, "0")}`;
const challenge = (n: number, changes: Record<string, unknown> = {}) => ({
  __typename: "Challenge", id: ID(n), name: `Example Hackathon ${n}`, isClosed: false, shortDescription: "Synthetic.", prize: 100000, prizeDecimals: 0,
  prizeCurrency: { __ref: "PrizeCurrency:usd" }, organization: { __ref: "Organization:o" }, slug: `ExampleHack${n}`, steps: [{ __ref: "ChallengeStep:s" }], ...changes,
});
const page = (challenges: Record<string, unknown>[], recordCount = challenges.length) => {
  const cache = {
    ...Object.fromEntries(challenges.map((c, i) => [`Challenge:${i}`, c])),
    "PrizeCurrency:usd": { name: "USD" }, "Organization:o": { name: "Example Org", slug: "example-org" }, "ChallengeStep:s": { startDate: "2027-02-05T05:00:00.000Z" },
    ROOT_QUERY: { 'challenges({"page":0})': challenges.map((_, i) => ({ __ref: `Challenge:${i}` })), 'challengesPageInfo({})': { recordCount } },
  };
  return `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { apolloState: cache } })}</script></body></html>`;
};
const serving = (html: string): Fetcher => ({
  requests: 1,
  async get({ url }) {
    expect(url).toBe(LIST_URL);
    return { status: 200, body: new TextEncoder().encode(html), tier: "plain" };
  },
});
const read = (html: string) => taikaiConnector(serving(html), NOW);

describe("taikai", () => {
  it("reads a hackathon with its prize and organiser, and its deadline as unknown", async () => {
    const got = await read(page([challenge(1)]));
    expect(got.listings).toHaveLength(1);
    expect(got.listings[0]).toMatchObject({
      opportunity_type: "contest", external_id: ID(1), title: "Example Hackathon 1", company: "Example Org", url: "https://taikai.network/example-org/hackathons/ExampleHack1",
      budget_max: 100000, currency: "USD", hackathon: true, listing_closed: false, deadline: null, online: null,
    });
    expect([got.seen, got.rejected, got.examined, got.truncated]).toEqual([1, 0, 1, false]);
  });

  it("keeps the amount unknown for a zero prize, a prize in decimals or a missing currency", async () => {
    const got = await read(page([challenge(1, { prize: 0 }), challenge(2, { prize: 4000, prizeDecimals: 2 }), challenge(3, { prizeCurrency: null }), challenge(4, { prize: "9" })]));
    expect(got.listings.map((l) => [l.budget_max, l.currency])).toEqual(Array(4).fill([null, null]));
    expect(got.listings[1].extra).toMatchObject({ prize: 4000, prize_decimals: 2, prize_currency: "USD" });
  });

  it("reads a prize in a token", async () => {
    const html = page([challenge(1)]).replace('"name":"USD"', '"name":"USDC"');
    expect((await read(html)).listings[0]).toMatchObject({ budget_max: 100000, currency: "USDC" });
  });

  it("says the read is cut short only when the site has more and the oldest one shown is still open", async () => {
    const closed = challenge(2, { isClosed: true });
    expect([(await read(page([challenge(1)], 279))).truncated, (await read(page([challenge(1), closed], 279))).truncated, (await read(page([challenge(1)]))).truncated]).toEqual([true, false, false]);
  });

  it("keeps a hackathon listed twice once", async () => {
    const got = await read(page([challenge(1), challenge(1), challenge(2)]));
    expect(got.listings.map((l) => l.external_id)).toEqual([ID(1), ID(2)]);
  });

  it("sets aside a hackathon without an id, title, state or address", async () => {
    const got = await read(page([challenge(1), challenge(2), challenge(3), challenge(4), challenge(5), challenge(6, { id: "x" }), challenge(7, { name: "" }), challenge(8, { isClosed: null }), challenge(9, { slug: "../x" })]));
    expect([got.listings.length, got.rejected, got.examined]).toEqual([5, 4, 9]);
  });

  it("refuses a page without the list", async () => {
    for (const html of ["<html></html>", '<script id="__NEXT_DATA__">x</script>', page([])]) await expect(read(html)).rejects.toThrow(/taikai/);
  });

  describe("through intake", () => {
    let db: PgDb, close: () => Promise<void>;
    beforeAll(async () => ({ db, close } = await freshPg()));
    afterAll(async () => close());
    beforeEach(async () => db.execute(sql`truncate listings cascade`));

    it("marks an open hackathon gone once newer ones push it off the page", async () => {
      await collectSource(db, "taikai", NOW, serving(page([challenge(1)])));
      await collectSource(db, "taikai", NOW, serving(page([challenge(3), challenge(2, { isClosed: true })], 279)));
      expect((await listingBy(db, "taikai", ID(1)))?.goneAt).not.toBeNull();
    });

    it("marks a stored hackathon closed once the site does, and a repeated read changes nothing", async () => {
      expect((await collectSource(db, "taikai", NOW, serving(page([challenge(1)])))).intake).toMatchObject({ inserted: 1 });
      expect((await collectSource(db, "taikai", NOW, serving(page([challenge(1)])))).intake).toMatchObject({ inserted: 0, unchanged: 1 });
      await collectSource(db, "taikai", NOW, serving(page([challenge(1, { isClosed: true })])));
      expect(await listingBy(db, "taikai", ID(1))).toMatchObject({ listingClosed: true, deadlineKind: null });
    });
  });
});
