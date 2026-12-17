import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgDb } from "@/db/pg/client";
import { listingBy } from "@/modules/listings/public";
import { FetchError, type Fetcher } from "@/platform/fetch";
import { collectSource } from "@/services/collect";
import {
  DEVFOLIO_SETTINGS,
  devfolioConnector,
  FILTERS,
  MAX_PAGES_PER_FILTER,
  normalize,
  pageUrl,
  parsePage,
  PER_PAGE,
  scan,
  type DevfolioFilter,
} from ".";
import { freshPg } from "../../../../tests/helpers/pg";

// Opportunity types plan step 6e. Synthetic hackathons shaped on the fields measured 2026-12-17
// (docs/plans/2026-11-20-opportunity-types/sources.md); no captured page.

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

const uuidOf = (n: number) => n.toString(16).padStart(32, "0");

const hackathon = (n: number, changes: Record<string, unknown> = {}) => {
  const settingChanges = (changes.hackathon_setting ?? {}) as Record<string, unknown>;
  const { hackathon_setting: _ignored, ...rest } = changes;
  return {
    uuid: uuidOf(n),
    slug: `example-hack-${n}`,
    name: `Example Hack ${n}`,
    tagline: `Build AI tools at Example Hack ${n}`,
    desc: `Full details for Example Hack ${n}.`,
    type: "HACKATHON",
    status: "publish",
    private: false,
    is_online: true,
    is_university_hackathon: false,
    starts_at: "2027-01-10T01:00:00.000Z",
    ends_at: "2027-01-12T18:00:00.000Z",
    timezone: "Asia/Taipei",
    city: null,
    state: null,
    country: null,
    location: null,
    team_min: 1,
    team_size: 4,
    themes: [{ uuid: "t1", name: "AI", verified: true }, { uuid: "t2", name: "Open Source", verified: true }],
    hackathon_setting: {
      subdomain: `example-hack-${n}`,
      is_hybrid: false,
      reg_starts_at: "2026-12-10T00:00:00.000Z",
      reg_ends_at: "2027-01-05T18:00:00.000Z",
      review: false,
      paid: false,
      tokenproof_gating_enabled: false,
      ...settingChanges,
    },
    ...rest,
  };
};

const filterPages = (
  filter: DevfolioFilter,
  all: unknown[],
  rows = PER_PAGE,
  count = all.length,
): Record<string, string> => {
  if (all.length === 0) {
    return { [pageUrl(filter, 1)]: JSON.stringify({ result: [], count, pages: 0 }) };
  }
  const pages = Math.ceil(all.length / rows);
  const out: Record<string, string> = {};
  for (let p = 1; p <= pages; p++) {
    out[pageUrl(filter, p)] = JSON.stringify({ result: all.slice((p - 1) * rows, p * rows), count, pages });
  }
  return out;
};

const api = (
  open: unknown[],
  upcoming: unknown[] = [],
  rows = PER_PAGE,
): Record<string, string> => ({
  ...filterPages("application_open", open, rows),
  ...filterPages("upcoming", upcoming, rows),
});

const many = (n: number, from = 1) => Array.from({ length: n }, (_, i) => hackathon(from + i));

describe("devfolio normalize", () => {
  it("normalizes an open hackathon with unknown organiser and prizes kept null", () => {
    expect(normalize(hackathon(1), "application_open")).toEqual({
      opportunity_type: "contest",
      external_id: uuidOf(1),
      title: "Example Hack 1",
      company: null,
      description: "Build AI tools at Example Hack 1\n\nFull details for Example Hack 1.",
      url: "https://example-hack-1.devfolio.co/",
      canonical_url: "https://example-hack-1.devfolio.co/",
      location: null,
      currency: null,
      budget_min: null,
      budget_max: null,
      prize_text: null,
      online: true,
      invite_only: null,
      hackathon: true,
      listing_closed: false,
      published_at: null,
      deadline: { kind: "instant", at: "2027-01-12T18:00:00.000Z" },
      registration_deadline: null,
      extra: {
        filter: "application_open",
        starts_at: "2027-01-10T01:00:00.000Z",
        registration_starts_at: "2026-12-10T00:00:00.000Z",
        registration_closes_at: "2027-01-05T18:00:00.000Z",
        timezone: "Asia/Taipei",
        is_hybrid: false,
        application_review: false,
        registration_fee: false,
        university_hackathon: false,
        team_size: [1, 4],
        themes: ["AI", "Open Source"],
      },
    });
  });

  it("maps invite_only only when private or tokenproof_gating_enabled is true; public stays unknown", () => {
    expect(normalize(hackathon(1)).invite_only).toBeNull();
    expect(normalize(hackathon(1, { private: true })).invite_only).toBe(true);
    expect(normalize(hackathon(1, { hackathon_setting: { tokenproof_gating_enabled: true } })).invite_only).toBe(true);
  });

  it("maps online to null for hybrid or missing flag, and boolean otherwise", () => {
    expect(normalize(hackathon(1, { is_online: false })).online).toBe(false);
    expect(normalize(hackathon(1, { is_online: true, hackathon_setting: { is_hybrid: true } })).online).toBeNull();
    expect(normalize(hackathon(1, { is_online: false, hackathon_setting: { is_hybrid: true } })).online).toBeNull();
    expect(normalize(hackathon(1, { is_online: null })).online).toBeNull();
  });

  it("joins city, state, country and falls back to location", () => {
    expect(normalize(hackathon(1, { city: "Chiang Mai", state: "Chiang Mai", country: "Thailand", location: "4Seas" })).location).toBe("Chiang Mai, Chiang Mai, Thailand");
    expect(normalize(hackathon(1, { city: null, state: null, country: null, location: "Example Hall, Pune" })).location).toBe("Example Hall, Pune");
    expect(normalize(hackathon(1, { city: "", state: " ", country: null, location: "" })).location).toBeNull();
  });

  it("maps hackathon and listing_closed only from known markers", () => {
    expect(normalize(hackathon(1, { type: "BOUNTY" })).hackathon).toBeNull();
    expect(normalize(hackathon(1, { status: "draft" })).listing_closed).toBeNull();
  });

  it("preserves aware instant, zoneless no_timezone, invalid, and null deadlines", () => {
    expect(normalize(hackathon(1, { ends_at: "2027-01-12T18:00:00+05:30" })).deadline).toEqual({
      kind: "instant",
      at: "2027-01-12T12:30:00.000Z",
    });
    expect(normalize(hackathon(1, { ends_at: "2027-01-12T18:00:00" })).deadline).toEqual({
      kind: "no_timezone",
      text: "2027-01-12T18:00:00",
    });
    expect(normalize(hackathon(1, { ends_at: "not-a-date" })).deadline).toEqual({
      kind: "invalid",
      text: "not-a-date",
    });
    expect(normalize(hackathon(1, { ends_at: null })).deadline).toBeNull();
  });

  it("refuses invalid uuid, title, or slug", () => {
    const bads: Record<string, unknown>[] = [
      { uuid: "1234" },
      { uuid: uuidOf(10).toUpperCase() },
      { uuid: "00000000-0000-0000-0000-000000000001" },
      { uuid: "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz" },
      { name: "   " },
      { name: "a".repeat(501) },
      { slug: "BadSlug" },
      { slug: "-leading" },
      { slug: "trailing-" },
      { slug: "bad/slug" },
      { slug: "a".repeat(64) },
      { slug: "" },
    ];
    for (const changes of bads) {
      expect(() => normalize(hackathon(1, changes))).toThrow(/devfolio/);
    }
  });
});

describe("devfolio parsePage", () => {
  it("accepts a valid envelope and empty pages: 0", () => {
    const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    expect(parsePage(enc({ result: [hackathon(1)], count: 1, pages: 1 }))).toMatchObject({ count: 1, pages: 1 });
    expect(parsePage(enc({ result: [], count: 0, pages: 0 }))).toEqual({ entries: [], count: 0, pages: 0 });
  });

  it("refuses invalid JSON or bad envelopes", () => {
    const enc = (v: unknown) => new TextEncoder().encode(typeof v === "string" ? v : JSON.stringify(v));
    for (const bad of [
      "<html>",
      [],
      { result: "nope", count: 0, pages: 0 },
      { result: many(PER_PAGE + 1), count: PER_PAGE + 1, pages: 2 },
      { result: [], count: -1, pages: 0 },
      { result: [], count: 0, pages: -1 },
      { result: [hackathon(1)], count: 1, pages: 0 },
    ]) {
      expect(() => parsePage(enc(bad))).toThrow(/devfolio/);
    }
  });
});

describe("devfolio pages", () => {
  it("asks for application_open and upcoming hackathons with limit=50 from page 1", () => {
    for (const filter of FILTERS) {
      const u = new URL(pageUrl(filter, 1));
      expect([u.origin + u.pathname, Object.fromEntries(u.searchParams)]).toEqual([
        "https://api.devfolio.co/api/hackathons",
        { filter, page: "1", limit: "50" },
      ]);
    }
  });

  it("reads every page of both filters up to `pages`, even when a page is shorter than PER_PAGE", async () => {
    // 60 open across 2 pages of 40/20 (short page 1) + 2 upcoming on 1 page
    const f = serving({
      ...filterPages("application_open", many(60, 1), 40),
      ...filterPages("upcoming", many(2, 101)),
    });
    const got = await devfolioConnector(f);
    expect([f.urls, got.seen, got.listings.length, got.truncated]).toEqual([
      [pageUrl("application_open", 1), pageUrl("application_open", 2), pageUrl("upcoming", 1)],
      62,
      62,
      false,
    ]);
    expect(got.listings.every(got.sourceKept)).toBe(true);
  });

  it("stops at MAX_PAGES_PER_FILTER and marks the read truncated", async () => {
    const f = serving(api(many(PER_PAGE * (MAX_PAGES_PER_FILTER + 1), 1), many(2, 1000)));
    const got = await scan(f);
    expect([f.urls.length, got.truncated]).toEqual([MAX_PAGES_PER_FILTER + 1, true]);
    expect(DEVFOLIO_SETTINGS.maxRequestsPerRun).toBe(FILTERS.length * MAX_PAGES_PER_FILTER);
  });

  it("marks truncated when pages or count changes between pages or a uuid repeats within or across filters", async () => {
    const shiftedPages = api(many(60, 1), [], 30);
    shiftedPages[pageUrl("application_open", 2)] = shiftedPages[pageUrl("application_open", 2)].replace('"pages":2', '"pages":3');
    shiftedPages[pageUrl("application_open", 3)] = JSON.stringify({ result: [], count: 60, pages: 3 });
    expect((await scan(serving(shiftedPages))).truncated).toBe(true);

    const shiftedCount = api(many(60, 1), [], 30);
    shiftedCount[pageUrl("application_open", 2)] = shiftedCount[pageUrl("application_open", 2)].replace('"count":60', '"count":59');
    expect((await scan(serving(shiftedCount))).truncated).toBe(true);

    const dupInFilter = await scan(serving(api([hackathon(1), hackathon(1, { name: "Second" })])));
    expect([dupInFilter.listings.map((l) => l.title), dupInFilter.truncated]).toEqual([["Second"], true]);

    const dupAcrossFilters = await scan(serving(api([hackathon(1)], [hackathon(1, { name: "Moved" })])));
    expect([dupAcrossFilters.listings.map((l) => l.title), dupAcrossFilters.truncated]).toEqual([["Moved"], true]);
  });

  it("handles empty filters cleanly as complete", async () => {
    expect(await scan(serving(api([], [])))).toMatchObject({ seen: 0, listings: [], truncated: false, rejected: 0 });
  });

  it("sets aside one bad hackathon", async () => {
    const got = await scan(serving(api([hackathon(1), hackathon(2, { slug: "bad/slug" }), hackathon(3)])));
    expect([got.listings.map((l) => l.external_id), got.rejected, got.examined]).toEqual([[uuidOf(1), uuidOf(3)], 1, 3]);
  });

  it("exposes expected catalog settings", () => {
    expect(DEVFOLIO_SETTINGS).toMatchObject({
      opportunityType: "contest",
      name: "devfolio",
      label: "Devfolio",
      maxTier: "plain",
      completeRead: true,
    });
    expect(DEVFOLIO_SETTINGS.minIntervalMs).toBeGreaterThanOrEqual(1_000);
  });
});

describe("devfolio through intake", () => {
  let db: PgDb, close: () => Promise<void>;
  beforeAll(async () => ({ db, close } = await freshPg()));
  afterAll(async () => close());
  beforeEach(async () => db.execute(sql`truncate listings cascade`));
  const NOW = new Date("2026-12-17T08:00:00Z");

  it("stores open and upcoming hackathons, keeps unknown fields null, and inserts no rows on a repeat read", async () => {
    const pages = api(
      [hackathon(1)],
      [hackathon(2, { is_online: false, private: true, ends_at: null })],
    );
    const first = await collectSource(db, "devfolio", NOW, serving(pages));
    expect(first.intake).toEqual({ inserted: 2, updated: 0, unchanged: 0, versioned: 0 });
    expect(await listingBy(db, "devfolio", uuidOf(1))).toMatchObject({
      opportunityType: "contest",
      prizeText: null,
      budgetMax: null,
      currency: null,
      deadlineKind: "instant",
      hackathon: true,
      online: true,
      inviteOnly: null,
    });
    expect(await listingBy(db, "devfolio", uuidOf(2))).toMatchObject({
      online: false,
      inviteOnly: true,
      deadlineKind: null,
      deadlineAt: null,
      hardExcluded: false,
    });
    const second = await collectSource(db, "devfolio", new Date(NOW.getTime() + 86_400_000), serving(pages));
    expect(second.intake).toEqual({ inserted: 0, updated: 0, unchanged: 2, versioned: 0 });
  });

  it("marks a hackathon gone only after a complete read without it", async () => {
    await collectSource(db, "devfolio", NOW, serving(api([hackathon(1), hackathon(2)])));
    await collectSource(db, "devfolio", NOW, serving(api([hackathon(1)], [hackathon(1)])));
    expect((await listingBy(db, "devfolio", uuidOf(2)))?.goneAt).toBeNull();
    await collectSource(db, "devfolio", NOW, serving(api([hackathon(1)])));
    expect((await listingBy(db, "devfolio", uuidOf(2)))?.goneAt).toEqual(NOW);
  });

  it("refuses the run when more than half the hackathons are rejected", async () => {
    await expect(collectSource(db, "devfolio", NOW, serving(api([hackathon(1, { slug: "bad/slug" })])))).rejects.toThrow(/refused/);
  });
});
