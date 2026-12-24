import { SourceError } from "@/modules/sources/public";
import type { RunCounts } from "@/modules/runs/public";
import { FetchError } from "@/platform/fetch";
import type { IntakeCounts } from "@/modules/listings/public";

// What one run of one source did, for page and mail sources alike (services/collect, services/collect-mail).

/**
 * `truncated`: the source stopped at its read cap (old partial); `rejected`: listings the connector set aside,
 * out of `examined` entries checked. Step 6 records both (a run is partial when `truncated || rejected > 0`).
 * `stored`: every listing written (plan D9: all of them); `externalIds`: the stored ones.
 */
export type SourceRun = { source: string; seen: number; stored: number; requests: number; intake: IntakeCounts; externalIds: string[]; truncated: boolean; rejected: number; examined: number; reread?: number; rereadRejected?: number };

export const errorKind = (e: unknown) => (e instanceof FetchError || e instanceof SourceError ? e.kind : "internal");
/** The stored error: a code only, never a message, which can quote a page or a failed query's listing params. */
export const errorCode = (e: unknown) => (e instanceof FetchError && e.status !== null ? `http_${e.status}` : e instanceof Error ? e.name : "unknown");

/** A run's counts as run_sources keeps them. */
export const countsOf = (r: SourceRun, attempts: number): RunCounts => ({
  seen: r.seen, examined: r.examined, rejected: r.rejected, truncated: r.truncated, stored: r.stored,
  requests: r.requests, attempts, ...r.intake, ...(r.reread === undefined ? {} : { reread: r.reread, rereadRejected: r.rereadRejected ?? 0 }),
});
