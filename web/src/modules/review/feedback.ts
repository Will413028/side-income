import { and, eq, inArray } from "drizzle-orm";
import type { PgDb } from "@/db/pg/client";
import { listingFeedback, listingFeedbackEvents, listings, OPPORTUNITY_TYPES, type SKIP_REASONS } from "@/db/pg/schema";
import type { FeedbackState } from "@/modules/evaluation/public";
import { Conflict, NotFound } from "@/platform/errors";

// Save/skip (step-3-design.md, listing_feedback): the page sends back the feedback revision it showed
// as its token, and a write at any other revision is refused, so two tabs never overwrite each other
// silently. Every accepted write appends an event with its revision.

export const STALE_FEEDBACK = "職缺或收藏狀態已更新，請重新載入";

export type SkipReason = (typeof SKIP_REASONS)[number];
export type FeedbackChange = { id: number; token: string; state: FeedbackState; /** Of a skip an undo writes back; none otherwise. */ reason?: SkipReason | null };
/** What a write did: the new revision, and the state it replaced (what an undo writes back). */
export type FeedbackChanged = { id: number; revision: number; was: FeedbackState; wasReason: SkipReason | null };

/** The token a page renders for a listing: its feedback revision, 0 before the first write. */
export const feedbackToken = (revision: number) => String(revision);

const revisionOf = (token: string) => (/^(0|[1-9][0-9]{0,8})$/.test(token) ? Number(token) : null);

/**
 * Writes every change, or none when one of them is refused: a token that is not the listing's current
 * revision, or a listing that is missing. A listing of a type this image does not know is not found, as on
 * its page (services/pages listingDetail).
 */
export async function changeFeedback(db: PgDb, changes: readonly FeedbackChange[], now = new Date()): Promise<FeedbackChanged[]> {
  return db.transaction(async (tx) => {
    const done: FeedbackChanged[] = [];
    // In id order, so two overlapping writes lock the rows in the same order.
    for (const { id, token, state, reason } of [...changes].sort((a, b) => a.id - b.id)) {
      const expected = revisionOf(token);
      // Locking the listing row serializes writes to one listing, also the first one (no feedback row yet).
      const [listing] = await tx.select({ id: listings.id }).from(listings).where(and(eq(listings.id, id), inArray(listings.opportunityType, [...OPPORTUNITY_TYPES]))).for("update");
      if (!listing) throw new NotFound(String(id));
      const [current] = await tx.select({ revision: listingFeedback.revision, state: listingFeedback.state, reason: listingFeedback.skipReason }).from(listingFeedback).where(eq(listingFeedback.listingId, id));
      if (expected === null || expected !== (current?.revision ?? 0)) throw new Conflict(STALE_FEEDBACK);
      const revision = expected + 1, skipReason = state === "skipped" ? reason ?? null : null;
      await tx.insert(listingFeedback).values({ listingId: id, state, revision, updatedAt: now, skipReason })
        .onConflictDoUpdate({ target: listingFeedback.listingId, set: { state, revision, updatedAt: now, skipReason } });
      await tx.insert(listingFeedbackEvents).values({ listingId: id, revision, state, createdAt: now });
      done.push({ id, revision, was: current?.state ?? "neutral", wasReason: current?.state === "skipped" ? current.reason : null });
    }
    return done;
  });
}

/** Writes `state` when `token` is the listing's current revision; returns the new revision. */
export async function setFeedback(db: PgDb, id: number, token: string, state: FeedbackState, now = new Date()): Promise<number> {
  return (await changeFeedback(db, [{ id, token, state }], now))[0].revision;
}

/** Notes why listings were skipped. It changes no state, so the revision stays and an undo still applies. */
export async function setSkipReason(db: PgDb, items: readonly { id: number; token: string }[], reason: SkipReason): Promise<void> {
  await db.transaction(async (tx) => {
    for (const { id, token } of [...items].sort((a, b) => a.id - b.id)) {
      const written = await tx.update(listingFeedback).set({ skipReason: reason })
        .where(and(eq(listingFeedback.listingId, id), eq(listingFeedback.revision, revisionOf(token) ?? -1), eq(listingFeedback.state, "skipped")))
        .returning({ id: listingFeedback.listingId });
      if (!written.length) throw new Conflict(STALE_FEEDBACK);
    }
  });
}
