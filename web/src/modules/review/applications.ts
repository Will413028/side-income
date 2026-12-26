import { and, eq, inArray } from "drizzle-orm";
import type { PgDb } from "@/db/pg/client";
import { APPLICATION_STATUSES, listingApplications, listings } from "@/db/pg/schema";
import { Conflict, InvalidAction, NotFound } from "@/platform/errors";

// The person's own record of having applied (ADR 2026-12-27): a status, a day and one note per job. Nothing
// here applies for them or contacts anyone. Writes carry the revision the page showed, like feedback.

export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];
export type Application = { status: ApplicationStatus; appliedOn: string; note: string; revision: number };
export const STALE_APPLICATION = "投遞紀錄已更新，請重新載入";
export const NOTE_LIMIT = 500;
/** Days without an answer before an application is marked for a follow-up. */
export const FOLLOW_UP_DAYS = 7;

const DAY_MS = 86_400_000;
/** The calendar day in Taiwan (UTC+8, no daylight saving). */
export const taipeiDay = (now: Date) => new Date(now.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);

/** Days since applying when it is over FOLLOW_UP_DAYS and still unanswered; otherwise null. */
export function waitingDays(a: Pick<Application, "status" | "appliedOn">, now: Date): number | null {
  const days = Math.round((Date.parse(taipeiDay(now)) - Date.parse(a.appliedOn)) / DAY_MS);
  return a.status === "applied" && days > FOLLOW_UP_DAYS ? days : null;
}

function validApplication(given: { status: string; appliedOn: string; note: string }, now: Date) {
  const status = APPLICATION_STATUSES.find((s) => s === given.status), day = given.appliedOn, note = given.note.trim();
  if (!status) throw new InvalidAction("投遞狀態不符");
  const at = /^20\d{2}-\d{2}-\d{2}$/.test(day) ? new Date(`${day}T00:00:00Z`) : null;
  if (!at || Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day) throw new InvalidAction("投遞日期不符");
  if (day > taipeiDay(now)) throw new InvalidAction("投遞日期不能在今天之後");
  if ([...note].length > NOTE_LIMIT) throw new InvalidAction(`備註最多 ${NOTE_LIMIT} 字`);
  return { status, appliedOn: day, note };
}

const columns = { status: listingApplications.status, appliedOn: listingApplications.appliedOn, note: listingApplications.note, revision: listingApplications.revision };

/** Saves the application of one job at the revision the page showed (0: none yet). */
export async function saveApplication(db: PgDb, id: number, revision: number, given: { status: string; appliedOn: string; note: string }, now = new Date()): Promise<void> {
  // A first record starts at the time in seconds, not at 1: one saved after a removal never gets a revision
  // that a page still showing the removed one holds.
  const values = { ...validApplication(given, now), revision: revision === 0 ? Math.floor(now.getTime() / 1000) : revision + 1, updatedAt: now };
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= 2 ** 31 - 1) throw new Conflict(STALE_APPLICATION);
  await db.transaction(async (tx) => {
    // The same lock as feedback: retention skips a locked listing, so it cannot delete one being recorded.
    const [job] = await tx.select({ id: listings.id }).from(listings).where(and(eq(listings.id, id), eq(listings.opportunityType, "job"))).for("update");
    if (!job) throw new NotFound(String(id));
    const [current] = await tx.select({ revision: listingApplications.revision }).from(listingApplications).where(eq(listingApplications.listingId, id));
    if (revision !== (current?.revision ?? 0)) throw new Conflict(STALE_APPLICATION);
    await tx.insert(listingApplications).values({ listingId: id, ...values }).onConflictDoUpdate({ target: listingApplications.listingId, set: values });
  });
}

/** Removes a record made by mistake; the listing and its feedback stay. */
export async function removeApplication(db: PgDb, id: number, revision: number): Promise<void> {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= 2 ** 31) throw new Conflict(STALE_APPLICATION);
  const gone = await db.delete(listingApplications).where(and(eq(listingApplications.listingId, id), eq(listingApplications.revision, revision))).returning({ id: listingApplications.listingId });
  if (!gone.length) throw new Conflict(STALE_APPLICATION);
}

export async function applicationsOf(db: PgDb, ids: readonly number[]): Promise<Map<number, Application>> {
  if (!ids.length) return new Map();
  const rows = await db.select({ id: listingApplications.listingId, ...columns }).from(listingApplications).where(inArray(listingApplications.listingId, [...ids]));
  return new Map(rows.map(({ id, ...a }) => [id, a]));
}

const ORDER: Record<ApplicationStatus, number> = { interviewing: 1, applied: 2, closed: 3 };

/** Every application: those waiting for a follow-up first, then by status, the latest day first. */
export async function allApplications(db: PgDb, now: Date): Promise<{ id: number; application: Application }[]> {
  const rows = await db.select({ id: listingApplications.listingId, ...columns }).from(listingApplications);
  const order = (a: Application) => (waitingDays(a, now) !== null ? 0 : ORDER[a.status]);
  return rows.map(({ id, ...application }) => ({ id, application }))
    .sort((a, b) => order(a.application) - order(b.application) || b.application.appliedOn.localeCompare(a.application.appliedOn) || b.id - a.id);
}
