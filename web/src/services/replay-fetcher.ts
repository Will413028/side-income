import type { PgDb } from "@/db/pg/client";
import { sourceSettings } from "@/modules/sources/public";
import { createFetcher, FetchError, type Fetcher, type FetchPolicy } from "@/platform/fetch";
import { recordExternal, type SourceRecord } from "@/modules/runs/public";
import { collectSource, type SourceRun } from "./collect";
import { countsOf, errorCode, errorKind } from "./source-run";

export const MAX_RECORDED_PAGES = 100;
/** The largest payload read; three Unstop pages were 3.9 MB on 2026-12-24. */
export const MAX_PAYLOAD_BYTES = 16_000_000;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

export type RecordedSourcePayload = {
  source: string;
  pages: Record<string, string>;
  seen: number;
  rejected: number;
  truncated: boolean;
  requests: number;
};

/**
 * Validates and extracts a `{ source, pages }` JSON envelope produced by `recordSourcePages` /
 * `fetch-source-stdout.ts`. Returns a null-prototype map of http(s) URL -> UTF-8 response body.
 */
export function parseRecordedPages(raw: string, expectedSource: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`replay: payload is not valid JSON`);
  }
  if (!isPlainObject(parsed)) throw new Error("replay: payload must be an object");
  if (parsed.source !== expectedSource) throw new Error(`replay: expected source ${expectedSource}`);
  if (!isPlainObject(parsed.pages)) throw new Error("replay: pages must be an object");

  const entries = Object.entries(parsed.pages);
  if (entries.length === 0) throw new Error("replay: pages must not be empty");
  if (entries.length > MAX_RECORDED_PAGES) throw new Error(`replay: more than ${MAX_RECORDED_PAGES} pages`);

  const out: Record<string, string> = Object.create(null);
  for (const [url, body] of entries) {
    if (FORBIDDEN_KEYS.has(url)) throw new Error(`replay: forbidden key ${url}`);
    const parsedUrl = URL.canParse(url) ? new URL(url) : null;
    if (!parsedUrl || (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")) {
      throw new Error(`replay: invalid URL ${url}`);
    }
    if (typeof body !== "string") throw new Error(`replay: non-string body for ${url}`);
    out[url] = body;
  }
  return out;
}

/**
 * Builds an offline `Fetcher` over pre-recorded `{ url: body }` pages, enforcing `maxRequestsPerRun`,
 * `maxBytes`, and missing-URL network errors just like `createFetcher`.
 */
export function replayFetcher(
  pages: Record<string, string>,
  policy: Pick<FetchPolicy, "maxRequestsPerRun" | "maxTier">,
): Fetcher {
  let requests = 0;
  const encoder = new TextEncoder();
  return {
    get requests() {
      return requests;
    },
    async get({ url, maxBytes }) {
      if (requests >= policy.maxRequestsPerRun) {
        throw new FetchError("request_limit", `over ${policy.maxRequestsPerRun} requests this run`);
      }
      requests++;
      if (!Object.hasOwn(pages, url)) throw new FetchError("network", `unrecorded URL ${url}`);
      const body = encoder.encode(pages[url]);
      if (body.byteLength > maxBytes) throw new FetchError("too_large", `body over ${maxBytes} bytes`);
      return { status: 200, body, tier: policy.maxTier };
    },
  };
}

/**
 * Runs a page source's connector (typically on a residential host) and captures every fetched UTF-8
 * response keyed by request URL so it can be replayed into `ingestSourceFromPages` on the VM.
 */
export async function recordSourcePages(sourceName: string, fetcher?: Fetcher, now = new Date()): Promise<RecordedSourcePayload> {
  const s = sourceSettings(sourceName);
  if (s.kind === "mail") throw new Error(`${s.name} is a mail source and cannot be recorded as HTTP pages`);
  const base = fetcher ?? createFetcher({ ...s, maxTier: "plain" });
  const pages: Record<string, string> = Object.create(null);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const recorder: Fetcher = {
    get requests() {
      return base.requests;
    },
    async get(req) {
      const res = await base.get(req);
      pages[req.url] = decoder.decode(res.body);
      return res;
    },
  };
  const collected = await s.connector(recorder, now);
  return {
    source: s.name,
    pages,
    seen: collected.seen,
    rejected: collected.rejected ?? 0,
    truncated: collected.truncated === true,
    requests: recorder.requests,
  };
}

/**
 * Replays recorded pages for a page source through `collectSource`, and records the outcome like a daily
 * read: retention and /sources go by run_sources.
 */
export async function ingestSourceFromPages(
  db: PgDb,
  sourceName: string,
  pages: Record<string, string>,
  now = new Date(),
): Promise<SourceRun> {
  const s = sourceSettings(sourceName);
  if (s.kind === "mail") throw new Error(`${s.name} is a mail source and cannot be ingested from recorded pages`);
  const record = { source: s.name, tier: s.maxTier, startedAt: now, finishedAt: now };
  // The listings are committed by then: a record that cannot be written is logged, never reported as a failed read.
  const write = (r: Pick<SourceRecord, "status" | "reason" | "error" | "counts">) =>
    recordExternal(db, { ...record, ...r }).catch(() => console.error(`external read not recorded: ${s.name}`));
  let run: SourceRun;
  try {
    run = await collectSource(db, s, now, replayFetcher(pages, s));
  } catch (e) {
    await write({ status: "failed", reason: errorKind(e), error: errorCode(e), counts: { attempts: 1 } });
    throw e;
  }
  await write({ status: "ok", reason: null, error: null, counts: countsOf(run, 1) });
  return run;
}
