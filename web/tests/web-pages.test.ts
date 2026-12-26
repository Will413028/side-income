import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { PgDb } from "@/db/pg/client";
import { listingFeedback, listingFeedbackEvents, SKIP_REASONS } from "@/db/pg/schema";
import { DEFAULT_SETTINGS, readSettings, type Settings } from "@/modules/evaluation/public";
import { intakeListings, listingBy } from "@/modules/listings/public";
import { saveApplication, setFeedback, type SkipReason } from "@/modules/review/public";
import { Conflict, InvalidAction, InvalidSettings, NotFound } from "@/platform/errors";
import { deleteApplication, listApplied, listingDetail, listingId, listJobs, listPicks, listQuery, PAGE_SIZE, settingsPage, writeApplication, writeFeedback, writeSettings, writeSkipReason } from "@/services/pages";
import { freshPg } from "./helpers/pg";

// Plan step 3c: what the JSON API reads and writes for the list, detail and settings pages, on
// Postgres (PGlite here, a real server in CI). /sources and the page log are in tests/web-sources.test.ts.

const SOURCE = "jobicy";
const now = new Date("2026-11-03T02:00:00Z");
const job = (externalId: string, changes: Record<string, unknown> = {}) => ({
  external_id: externalId, title: "Backend API contractor", description: "Build an LLM automation backend",
  url: `https://example.com/jobs/${externalId}`, kind: "contract", published_at: "2026-11-02T00:00:00Z", ...changes,
});

let db: PgDb, close: () => Promise<void>;
/** A job's detail view; the loader answers by type (opportunity types plan step 5). */
const jobDetail = async (d: PgDb, at: Date, text: string) => {
  const detail = await listingDetail(d, at, text);
  if (detail.type !== "job") throw new Error(`${text} is a ${detail.type}`);
  return detail.job;
};
/** A listing's surrogate id as a URL carries it. */
const key = async (externalId: string, source = SOURCE) => String((await listingBy(db, source, externalId))!.id);
beforeAll(async () => ({ db, close } = await freshPg()));
afterAll(async () => close());

beforeEach(async () => {
  await db.execute(sql`truncate listings, settings cascade`);
  const many = Array.from({ length: PAGE_SIZE + 5 }, (_, i) => job(`c${String(i).padStart(3, "0")}`));
  await intakeListings(db, SOURCE, [...many, job("liked"), job("skipped"), job("design", { title: "Logo design", description: "Brand refresh" })], "page", now);
  await setFeedback(db, +await key("liked"), "0", "interested", now);
  await setFeedback(db, +await key("skipped"), "0", "skipped", now);
});

const change = (id: string, token: string, state: "interested" | "skipped" | "neutral", reason: SkipReason | null = null) =>
  writeFeedback(db, [{ id: Number(id), token, state, reason }], now);
const rowOf = async (id: number) => (await db.select().from(listingFeedback).where(eq(listingFeedback.listingId, id)))[0]!;
const feedbackOf = async (id: string) => (await db.select().from(listingFeedback).where(eq(listingFeedback.listingId, Number(id))))[0]?.state ?? null;
const wanted: Settings = { ...DEFAULT_SETTINGS, maxWeeklyHours: 20, minFixedTwd: 3000, categories: ["AI agent", "後端／API"] };

describe("list and detail", () => {
  it("pages the candidates 50 at a time, ranked, and says whether a next page exists", async () => {
    const first = await listJobs(db, now, "candidates", 1), second = await listJobs(db, now, "candidates", 2);
    expect(first.jobs).toHaveLength(PAGE_SIZE);
    expect(first.hasNext).toBe(true);
    // The saved listing ranks first (+10); the skipped one and the design one are not candidates.
    expect(String(first.jobs[0].id)).toBe(await key("liked"));
    expect([...first.jobs, ...second.jobs].map((j) => String(j.id))).not.toContain(await key("skipped"));
    expect(second.hasNext).toBe(false);
    expect(first.jobs.length + second.jobs.length).toBe(PAGE_SIZE + 5 + 1);
    expect(first.jobs.every((j) => j.candidate)).toBe(true);
  });

  it("shows the saved, the skipped and all listings in their own views", async () => {
    expect((await listJobs(db, now, "saved", 1)).jobs.map((j) => String(j.id))).toEqual([await key("liked")]);
    expect((await listJobs(db, now, "skipped", 1)).jobs.map((j) => String(j.id))).toEqual([await key("skipped")]);
    const all = [...(await listJobs(db, now, "all", 1)).jobs, ...(await listJobs(db, now, "all", 2)).jobs];
    // The design listing is stored but hard-excluded (category score 0) and has no feedback: no view shows it (plan D9).
    expect(all).toHaveLength(PAGE_SIZE + 5 + 2);
    expect(all.map((j) => String(j.id))).not.toContain(await key("design"));
    expect(all.at(-1)!.candidate).toBe(false);
  });

  it("re-ranks after a settings save: a category left out leaves the candidates", async () => {
    expect((await listJobs(db, now, "candidates", 1)).jobs.length).toBe(PAGE_SIZE);
    const s = await readSettings(db);
    const category = (await jobDetail(db, now, await key("c000"))).category;
    await writeSettings(db, s.revision, { ...s.settings, categories: s.settings.categories.filter((c) => c !== category) });
    expect((await listJobs(db, now, "candidates", 1)).jobs).toHaveLength(0);
  });

  it("reads the query: unknown views and bad pages fall back to today's picks", () => {
    expect(listQuery({ view: "saved", page: "2" })).toEqual({ type: "job", view: "saved", page: 2 });
    expect(listQuery({ view: "evil", page: "0" })).toEqual({ type: "job", view: "picks", page: 1 });
    expect(listQuery({ view: ["saved"], page: "1e3" })).toEqual({ type: "job", view: "picks", page: 1 });
    expect(listQuery({ type: "contest", view: "picks" })).toEqual({ type: "contest", view: "candidates", page: 1 });
  });

  it("shows one listing with its token, and a missing one is NotFound", async () => {
    const detail = await jobDetail(db, now, await key("liked"));
    expect(detail.feedback).toBe("interested");
    expect(detail.token).toBe("1");
    expect((await jobDetail(db, now, await key("c000"))).token).toBe("0");
    await expect(jobDetail(db, now, "missing")).rejects.toBeInstanceOf(NotFound);
  });

  it("keeps unknown as unknown: no hours, no budget and no deadline are open questions, not exclusions", async () => {
    const detail = await jobDetail(db, now, await key("c000"));
    expect(detail.status).toBe("needs_info");
    expect(detail.questions).toEqual(expect.arrayContaining(["確認每週工時，需包含溝通與修改", "確認台灣接案資格", "確認申請截止時間與交付時程"]));
  });

  it("shows a mail listing's differing contents, the stored one first, and ranks by the possible one", async () => {
    await intakeListings(db, "mail_src", [job("m1", { weekly_hours: 50 })], "mail", now);
    await intakeListings(db, "mail_src", [job("m1", { weekly_hours: 10 })], "mail", new Date(now.getTime() + 1000));
    const detail = await jobDetail(db, now, await key("m1", "mail_src"));
    expect(detail.job.weekly_hours).toBe(50);
    expect(detail.status).toBe("excluded");
    expect(detail.conflict!.changedFields).toEqual(["weekly_hours"]);
    expect(detail.conflict!.versions.map((v) => [v.original, v.job.weekly_hours, v.status])).toEqual([[true, 50, "excluded"], [false, 10, "needs_info"]]);
    expect(detail.rankReasons).toContain("通知內容有差異；依可能符合的一份排序，需核對原文");
    expect(detail.rankedOn).toBe(detail.conflict!.versions[1].fingerprint);
    expect((await jobDetail(db, now, await key("c000"))).rankedOn).toBeNull();
    const m1 = await key("m1", "mail_src");
    const listed = (await listJobs(db, now, "candidates", 1)).jobs.find((j) => String(j.id) === m1);
    expect(listed?.candidate).toBe(true);
  });
});

describe("page edges", () => {
  it("treats an id that is not a positive int4 in plain ASCII digits as not found, before reaching the database", async () => {
    for (const text of ["0", "01", "-1", "1e3", "0x10", "2147483648", "99999999999", "١", " 1", "1.0"]) {
      await expect(jobDetail(db, now, text), text).rejects.toBeInstanceOf(NotFound);
      expect(() => listingId(text), text).toThrow(NotFound);
    }
    expect((await jobDetail(db, now, await key("c000"))).job.title).toBe("Backend API contractor");
  });

  it("says where the difference is when no shown field differs", async () => {
    await intakeListings(db, "mail_src", [job("m2", { published_at: "2026-11-01T00:00:00Z" })], "mail", now);
    await intakeListings(db, "mail_src", [job("m2")], "mail", now);
    const detail = await jobDetail(db, now, await key("m2", "mail_src"));
    expect(detail.conflict!.changedFields).toEqual([]);
  });
});

describe("feedback", () => {
  it("saves with the token the page showed, then refuses that stale token", async () => {
    const id = await key("c000");
    await change(id, (await jobDetail(db, now, id)).token, "interested");
    await expect(change(id, "0", "skipped")).rejects.toBeInstanceOf(Conflict);
    expect((await jobDetail(db, now, id)).feedback).toBe("interested");
    // Every accepted write is one event, at its revision.
    const events = await db.select().from(listingFeedbackEvents).where(eq(listingFeedbackEvents.listingId, +id));
    expect(events.map((e) => [e.revision, e.state])).toEqual([[1, "interested"]]);
  });

  it("refuses a token ahead of the stored revision and a malformed one", async () => {
    const id = await key("c000");
    for (const token of ["1", "01", "-1", "x", ""]) await expect(change(id, token, "interested"), token).rejects.toBeInstanceOf(Conflict);
    expect(await feedbackOf(id)).toBeNull();
  });

  it("restores a skipped listing to the candidates", async () => {
    const id = await key("skipped"), detail = await jobDetail(db, now, id);
    expect(detail.skipped).toBe(true);
    await change(id, detail.token, "neutral");
    expect((await listJobs(db, now, "skipped", 1)).jobs).toHaveLength(0);
    const pages = [...(await listJobs(db, now, "candidates", 1)).jobs, ...(await listJobs(db, now, "candidates", 2)).jobs];
    expect(pages.map((j) => String(j.id))).toContain(id);
  });

  it("changes nothing when stored data is inconsistent", async () => {
    // An event at revision 1 without its feedback row: the write's own event collides with it.
    const id = await key("c000");
    await db.insert(listingFeedbackEvents).values({ listingId: +id, revision: 1, state: "skipped" });
    await expect(change(id, "0", "interested")).rejects.toThrow();
    expect(await feedbackOf(id)).toBeNull();
  });

  it("undoes a skip to the state before it, and drops the reason with the skip", async () => {
    const id = await key("liked");
    expect(await change(id, "1", "skipped")).toEqual([{ id: +id, revision: 2, was: "interested", wasReason: null }]);
    await writeSkipReason(db, [{ id: +id, token: "2" }], "pay");
    expect((await rowOf(+id)).skipReason).toBe("pay");
    await change(id, "2", "interested");
    expect(await rowOf(+id)).toMatchObject({ state: "interested", revision: 3, skipReason: null });
    await expect(change(id, "2", "interested")).rejects.toBeInstanceOf(Conflict);
    await expect(writeSkipReason(db, [{ id: +id, token: "2" }], "pay")).rejects.toBeInstanceOf(Conflict);
  });

  it.each(SKIP_REASONS)("an undone restore brings the reason %s back", async (given) => {
    const id = await key("c000");
    await change(id, "0", "skipped");
    await writeSkipReason(db, [{ id: +id, token: "1" }], given);
    const [before] = await change(id, "1", "neutral");
    expect((await rowOf(+id)).skipReason).toBeNull();
    await change(id, "2", before!.was, before!.wasReason);
    expect(await rowOf(+id)).toMatchObject({ state: "skipped", skipReason: given });
  });

  it("gives similar postings one key, and skips them together, all or none", async () => {
    const description = "Competitive pay per accepted task. About the work: engineers with real depth in LLM automation and backend work.";
    await intakeListings(db, SOURCE, ["Physics", "Networks", "Robotics"].map((f, i) => job(`g${i}`, { title: `Software Engineer, ${f}`, description })), "page", now);
    const group = (await listJobs(db, now, "all", 1)).jobs.filter((j) => j.job.title.startsWith("Software Engineer"));
    expect(group).toHaveLength(3);
    expect(new Set(group.map((j) => j.similarKey)).size).toBe(1);
    const all = group.map((j) => ({ id: j.id, token: j.token, state: "skipped" as const }));
    await setFeedback(db, group[1]!.id, "0", "interested", now);
    await expect(writeFeedback(db, all, now)).rejects.toBeInstanceOf(Conflict);
    expect(await rowOf(group[0]!.id)).toBeUndefined();
    await writeFeedback(db, [all[0]!, all[2]!], now);
    expect((await listJobs(db, now, "skipped", 1)).jobs).toHaveLength(3);
  });
});

describe("settings", () => {
  it("saves at the revision the page showed, then refuses any other", async () => {
    await expect(writeSettings(db, 1, wanted)).rejects.toBeInstanceOf(Conflict); // nothing saved yet: only 0
    expect(await writeSettings(db, 0, wanted)).toBe(1);
    expect(await settingsPage(db)).toMatchObject({ revision: 1, maxWeeklyHours: 20, minFixedTwd: 3000, categories: ["AI agent", "後端／API"] });
    for (const revision of [0, 5]) await expect(writeSettings(db, revision, { ...wanted, maxWeeklyHours: 30 })).rejects.toBeInstanceOf(Conflict);
    expect(await settingsPage(db)).toMatchObject({ revision: 1, maxWeeklyHours: 20 });
  });

  it("refuses values out of range, not an integer, and no or an unknown category", async () => {
    for (const bad of [{ maxWeeklyHours: 200 }, { maxWeeklyHours: 2.5 }, { categories: [] }, { categories: ["設計"] }]) {
      await expect(writeSettings(db, 0, { ...wanted, ...bad } as Settings)).rejects.toBeInstanceOf(InvalidSettings);
    }
    expect((await readSettings(db)).revision).toBe(0);
  });

  it("no hours means no limit", async () => {
    await writeSettings(db, 0, { ...wanted, maxWeeklyHours: null });
    expect((await settingsPage(db)).maxWeeklyHours).toBeNull();
  });
});

describe("picks and applications", () => {
  it("shows today's picks, and counts the ones handled", async () => {
    const before = await listPicks(db, now);
    // beforeEach saved one and skipped one at this same time: both count as today's.
    expect([before.jobs.length, before.handled]).toEqual([8, 2]);
    await setFeedback(db, before.jobs[0]!.id, "0", "skipped", now);
    const after = await listPicks(db, now);
    expect([after.handled, after.jobs.map((j) => j.id)]).toEqual([3, before.jobs.slice(1).map((j) => j.id)]);
  });

  it("keeps an application, marks it after seven days without an answer, and removes it", async () => {
    const id = await key("liked"), today = "2026-11-03";
    const save = (revision: number, status: string, appliedOn: string, note = "") => writeApplication(db, id, revision, { status, appliedOn, note }, now);
    for (const [status, on, note = ""] of [["evil", today], ["applied", "2026-02-30"], ["applied", "2026-11-04"], ["applied", today, "x".repeat(501)]] as [string, string, string?][]) {
      await expect(save(0, status, on, note), `${status} ${on}`).rejects.toBeInstanceOf(InvalidAction);
    }
    await save(0, "applied", "2026-10-27", "報價 <b>");
    expect((await listApplied(db, now)).items[0]!.application).toMatchObject({ waiting: null, note: "報價 <b>" }); // the seventh day
    expect((await listApplied(db, new Date("2026-11-03T16:00:00Z"))).items[0]!.application.waiting).toBe(8);
    await expect(save(0, "closed", today)).rejects.toBeInstanceOf(Conflict);
    const first = (await listApplied(db, now)).items[0]!.application.revision;
    await save(first, "interviewing", "2026-10-01");
    expect((await listApplied(db, now)).items[0]!.application.waiting).toBeNull();
    await deleteApplication(db, id, first + 1);
    expect((await listApplied(db, now)).items).toEqual([]);
    // A record made after the removal is not the one an older page holds.
    await saveApplication(db, Number(id), 0, { status: "applied", appliedOn: today, note: "" }, new Date(now.getTime() + 60_000));
    for (const old of [first, first + 1]) await expect(deleteApplication(db, id, old)).rejects.toBeInstanceOf(Conflict);
    expect((await rowOf(Number(id))).state).toBe("interested");
  });
});
