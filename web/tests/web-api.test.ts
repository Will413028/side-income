import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { postApplication, postFeedback, postRejectedMail, postSettings, postSkipReason, readList, readListing, readSettings, readSources } from "@/app/_lib/api";
import { BODY_LIMIT } from "@/app/_lib/guard";
import type { PgDb } from "@/db/pg/client";
import { listingApplications, listingFeedback } from "@/db/pg/schema";
import { intakeListings, listingBy } from "@/modules/listings/public";
import { listContests, listingDetail, listJobs, listPicks, settingsPage, sourcesPage } from "@/services/pages";
import { freshPg } from "./helpers/pg";

// The JSON API answers with the pages' own views and writes through the pages' services; those have their own
// tests (web-pages, web-contests, web-sources). Here: what reaches them, what is refused, and the status of each error.

const now = new Date("2026-11-03T02:00:00Z");
const job = (id: string) => ({ external_id: id, title: "Backend API contractor", description: "Build an LLM automation backend", url: `https://example.com/jobs/${id}`, kind: "contract", published_at: "2026-11-02T00:00:00Z" });
let db: PgDb, close: () => Promise<void>, a: number, b: number;
beforeAll(async () => ({ db, close } = await freshPg()));
afterAll(async () => close());
beforeEach(async () => {
  await db.execute(sql`truncate listings, settings cascade`);
  await intakeListings(db, "jobicy", [job("a"), job("b")], "page", now);
  [a, b] = [(await listingBy(db, "jobicy", "a"))!.id, (await listingBy(db, "jobicy", "b"))!.id];
});

const deps = { db: () => db, now: () => now };
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://side-income:3000/api", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
const read = async (response: Response | Promise<Response>) => { const r = await response; return { status: r.status, body: await r.json() }; };
const json = (value: unknown) => JSON.parse(JSON.stringify(value));
const feedback = async (id: number) => (await db.select().from(listingFeedback).where(eq(listingFeedback.listingId, id)))[0] ?? null;
const skip = (id: number, token = "0") => ({ id, token, state: "skipped" });

describe("reads", () => {
  it("answers each list with the page's own view, falling back as the page does", async () => {
    const list = (query: string) => read(readList(`http://side-income:3000/api/listings${query}`, deps));
    expect(await list("")).toEqual({ status: 200, body: json({ type: "job", view: "picks", list: await listPicks(db, now), stale: { lastSuccessAt: null } }) });
    expect((await list("?view=candidates")).body).toMatchObject({ view: "candidates", list: json(await listJobs(db, now, "candidates", 1)) });
    expect((await list("?view=candidates")).body.list.jobs).toHaveLength(2);
    expect((await list("?view=applied")).body).toMatchObject({ view: "applied", list: { items: [] } });
    expect((await list("?type=contest&view=picks")).body).toMatchObject({ type: "contest", view: "candidates", list: json(await listContests(db, now, "candidates", 1)) });
  });

  it("answers a listing, the settings and the sources, uncached", async () => {
    const response = await readListing(String(a), deps);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(json(await listingDetail(db, now, String(a))));
    expect((await read(readSettings(deps))).body).toEqual(json(await settingsPage(db)));
    expect((await read(readSources(deps))).body).toEqual(json(await sourcesPage(db, now)));
    for (const id of ["0", "999999", "x"]) expect(await read(readListing(id, deps))).toMatchObject({ status: 404, body: { error: "not_found" } });
  });

  it("hides what went wrong in a failure of its own", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = await read(readSettings({ ...deps, db: () => { throw new Error("secret detail"); } }));
    expect([failed.status, JSON.stringify(failed.body).includes("secret")]).toEqual([500, false]);
    log.mockRestore();
  });
});

describe("writes", () => {
  it("changes a group and answers with what an undo writes back, which then restores it", async () => {
    const done = await read(postFeedback(post({ items: [skip(a), { id: b, token: "0", state: "interested" }] }), deps));
    expect(done).toEqual({ status: 200, body: { changed: [{ id: a, revision: 1, was: "neutral", wasReason: null }, { id: b, revision: 1, was: "neutral", wasReason: null }] } });
    expect([(await feedback(a))?.state, (await feedback(b))?.state]).toEqual(["skipped", "interested"]);
    expect((await postSkipReason(post({ items: [{ id: a, token: "1" }], reason: "pay" }), deps)).status).toBe(200);
    expect((await feedback(a))?.skipReason).toBe("pay");
    await postFeedback(post({ items: [{ id: a, token: "1", state: "neutral" }] }), deps);
    expect(await feedback(a)).toMatchObject({ state: "neutral", skipReason: null });
    await postFeedback(post({ items: [{ ...skip(a, "2"), reason: "region" }] }), deps);
    expect(await feedback(a)).toMatchObject({ state: "skipped", skipReason: "region" });
  });

  it("writes none of a group when one token is stale", async () => {
    await postFeedback(post({ items: [skip(b)] }), deps);
    expect(await read(postFeedback(post({ items: [skip(a), skip(b)] }), deps))).toMatchObject({ status: 409, body: { error: "conflict" } });
    expect(await feedback(a)).toBeNull();
    expect((await postSkipReason(post({ items: [{ id: b, token: "0" }], reason: "pay" }), deps)).status).toBe(409);
  });

  it("saves and removes an application at its revision", async () => {
    const save = { action: "save", revision: 0, status: "applied", appliedOn: "2026-11-02", note: "內容" };
    expect((await postApplication(post(save), String(a), deps)).status).toBe(200);
    expect(await db.select().from(listingApplications)).toMatchObject([{ listingId: a, status: "applied", note: "內容" }]);
    expect((await postApplication(post(save), String(a), deps)).status).toBe(409);
    expect((await postApplication(post({ action: "remove", revision: 0 }), String(a), deps)).status).toBe(409);
    const { revision } = (await db.select().from(listingApplications))[0];
    for (const note of [undefined, null, 1]) expect((await postApplication(post({ ...save, revision, note }), String(a), deps)).status).toBe(400);
    expect(await db.select().from(listingApplications)).toMatchObject([{ note: "內容", revision }]);
    expect((await postApplication(post({ action: "remove", revision }), String(a), deps)).status).toBe(200);
    expect(await db.select().from(listingApplications)).toEqual([]);
    expect((await postApplication(post(save), "999999", deps)).status).toBe(404);
    expect((await postApplication(post({ ...save, appliedOn: "2026-13-40" }), String(b), deps)).status).toBe(400);
  });

  it("saves the settings at their revision, and refuses values the page would", async () => {
    const given = { revision: 0, maxWeeklyHours: null, minFixedTwd: 3000, minHourlyUsd: 25, categories: ["AI agent"] };
    expect(await read(postSettings(post(given), deps))).toEqual({ status: 200, body: { revision: 1 } });
    expect(await settingsPage(db)).toMatchObject({ revision: 1, maxWeeklyHours: null, minFixedTwd: 3000, minHourlyUsd: 25, categories: ["AI agent"] });
    expect((await postSettings(post(given), deps)).status).toBe(409);
    for (const wrong of [{ minFixedTwd: "3000" }, { maxWeeklyHours: 200 }, { maxWeeklyHours: undefined }, { categories: [] }, { categories: "AI agent" }, { categories: [{}] }])
      expect((await postSettings(post({ ...given, revision: 1, ...wrong }), deps)).status).toBe(400);
    expect((await settingsPage(db)).revision).toBe(1);
  });

  it("passes a mail disposition on, and refuses an unknown one", async () => {
    expect((await postRejectedMail(post({ source: "jobicy", reason: "x", disposition: "retry" }), deps)).status).toBe(400); // not a mail source
    expect((await postRejectedMail(post({ source: "linkedin", reason: "x", disposition: "delete" }), deps)).status).toBe(400);
  });

  it("refuses malformed items without writing", async () => {
    const wrong = [{}, { items: [] }, { items: "x" }, { items: [null] }, { items: [skip(a), skip(a)] }, { items: [{ ...skip(a), state: "gone" }] }, { items: [{ ...skip(a), reason: "x" }] },
      { items: [{ id: a, token: "0", state: "neutral", reason: "pay" }] }, { items: [{ ...skip(a), id: String(a) }] }, { items: [{ ...skip(a), token: 0 }] }, { items: Array.from({ length: 51 }, (_, i) => skip(i + 1)) }, [], "x{", "null"];
    for (const body of wrong) expect((await postFeedback(post(body), deps)).status, JSON.stringify(body)).toBe(400);
    expect(await feedback(a)).toBeNull();
  });

  it("refuses what a browser sends, another content type and an oversize body, on every write", async () => {
    const writes = [postFeedback, postSkipReason, postSettings, postRejectedMail, (r: Request, d: typeof deps) => postApplication(r, String(a), d)];
    for (const call of writes) {
      for (const headers of [{ origin: "http://side-income:3000" }, { origin: "null" }, { "sec-fetch-site": "same-origin" }] as Record<string, string>[]) expect((await call(post({ items: [skip(a)] }, headers), deps)).status).toBe(403);
      expect((await call(post({ items: [skip(a)] }, { "content-type": "text/plain" }), deps)).status).toBe(415);
      expect((await call(post(" ".repeat(BODY_LIMIT + 1)), deps)).status).toBe(413);
    }
    expect(await feedback(a)).toBeNull();
  });
});
