import type { PgDb } from "@/db/pg/client";
import { SKIP_REASONS } from "@/db/pg/schema";
import type { FeedbackState, Settings } from "@/modules/evaluation/public";
import { Conflict, InvalidAction, InvalidSettings, NotFound } from "@/platform/errors";
import { deleteApplication, listApplied, listContests, listingDetail, listJobs, listPicks, listQuery, runStale, settingsPage, sourcesPage,
  writeApplication, writeFeedback, writeMailDisposition, writeSettings, writeSkipReason } from "@/services/pages";
import { BODY_LIMIT, NO_STORE, readCapped } from "./guard";
import { withPageLog } from "./page-log";

// The JSON API: what the pages show and write, for another server on the VM (the `api` network of deploy/compose.yaml)
// that renders it in its own pages. It answers with the services' own views, and its writes are the pages' writes.
// A write is for a server, never a page: a request with the headers a browser adds to every POST is refused, this
// site's own included, and another site could not send JSON without a preflight either. That server checks its own pages.

export type ApiDeps = { db: () => PgDb; now: () => Date };
type Body = Record<string, unknown>;

const STATES: readonly FeedbackState[] = ["neutral", "interested", "skipped"];
const MAX_ITEMS = 50; // a list page's cards, as for the pages' own forms

const answer = (status: number, body: unknown) => Response.json(body, { status, headers: NO_STORE });

/** Runs one call and maps what it throws to a status and `{ error, message }`; `message` is text for the person. */
async function run(route: string, call: () => Promise<unknown>): Promise<Response> {
  try {
    return answer(200, await withPageLog(route, call));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof Conflict) return answer(409, { error: "conflict", message });
    if (e instanceof NotFound) return answer(404, { error: "not_found", message: "找不到這筆職缺" });
    if (e instanceof InvalidAction || e instanceof InvalidSettings) return answer(400, { error: "invalid", message });
    console.error(`api failed: ${route} ${e instanceof Error ? e.stack ?? message : message}`);
    return answer(500, { error: "internal", message: "伺服器錯誤" });
  }
}

/** One page of a list as `/` shows it: `list` holds the view of its `type` and `view`. */
export function readList(url: string, deps: ApiDeps): Promise<Response> {
  return run("GET /api/listings", async () => {
    const { type, view, page } = listQuery(Object.fromEntries(new URL(url).searchParams));
    const db = deps.db(), now = deps.now();
    const load = async () => {
      if (type === "contest") return { type, view, list: await listContests(db, now, view === "picks" || view === "applied" ? "candidates" : view, page) };
      if (view === "picks") return { type, view, list: await listPicks(db, now) };
      if (view === "applied") return { type, view, list: await listApplied(db, now) };
      return { type, view, list: await listJobs(db, now, view, page) };
    };
    const [shown, stale] = await Promise.all([load(), runStale(db, now)]);
    return { ...shown, stale };
  });
}

export const readListing = (id: string, deps: ApiDeps) => run("GET /api/listings/[id]", async () => listingDetail(deps.db(), deps.now(), id));
export const readSettings = (deps: ApiDeps) => run("GET /api/settings", async () => settingsPage(deps.db()));
export const readSources = (deps: ApiDeps) => run("GET /api/sources", async () => sourcesPage(deps.db(), deps.now()));

/** `{ items: [{ id, token, state, reason? }] }`: all change or none. Answers with what each replaced, for an undo. */
export const postFeedback = (request: Request, deps: ApiDeps) => write(request, "POST /api/feedback", async (body) => {
  const items = itemsOf(body).map((item) => {
    const state = STATES.find((s) => s === item.state);
    const reason = item.reason == null ? null : SKIP_REASONS.find((r) => r === item.reason);
    if (!state || reason === undefined || (reason && state !== "skipped")) throw new InvalidAction("回饋欄位不符");
    return { id: item.id, token: item.token, state, reason };
  });
  return { changed: await writeFeedback(deps.db(), items, deps.now()) };
});

/** `{ items: [{ id, token }], reason }`: why the listings just skipped were skipped. */
export const postSkipReason = (request: Request, deps: ApiDeps) => write(request, "POST /api/feedback/reason", async (body) => {
  const items = itemsOf(body), reason = SKIP_REASONS.find((r) => r === body.reason);
  if (!reason) throw new InvalidAction("略過原因不符");
  await writeSkipReason(deps.db(), items, reason);
  return {};
});

/** `{ action: "save", revision, status, appliedOn, note }` or `{ action: "remove", revision }`. */
export const postApplication = (request: Request, id: string, deps: ApiDeps) => write(request, "POST /api/listings/[id]/application", async (body) => {
  const revision = integer(body.revision, "紀錄版本");
  if (body.action === "remove") await deleteApplication(deps.db(), id, revision);
  else if (body.action === "save") {
    await writeApplication(deps.db(), id, revision, { status: string(body.status, "投遞狀態"), appliedOn: string(body.appliedOn, "投遞日期"), note: string(body.note, "備註") }, deps.now());
  } else throw new InvalidAction("投遞紀錄欄位不符");
  return {};
});

/** `{ revision, maxWeeklyHours, minFixedTwd, minHourlyUsd, categories }`: ranges are checked by validSettings(). */
export const postSettings = (request: Request, deps: ApiDeps) => write(request, "POST /api/settings", async (body) => {
  if (!Array.isArray(body.categories)) throw new InvalidAction("專長分類不符");
  const revision = await writeSettings(deps.db(), integer(body.revision, "設定版本"), {
    maxWeeklyHours: body.maxWeeklyHours === null ? null : integer(body.maxWeeklyHours, "每週工時上限"),
    minFixedTwd: integer(body.minFixedTwd, "固定專案最低預算"),
    minHourlyUsd: body.minHourlyUsd === null ? null : integer(body.minHourlyUsd, "最低時薪"),
    categories: body.categories as Settings["categories"][number][],
  });
  return { revision };
});

/** `{ source, reason, disposition: "retry" | "dismissed" }`: answers with how many messages changed. */
export const postRejectedMail = (request: Request, deps: ApiDeps) => write(request, "POST /api/sources/rejected-mail", async (body) => {
  const { disposition } = body;
  if (disposition !== "retry" && disposition !== "dismissed") throw new InvalidAction("處理方式不符");
  return { changed: await writeMailDisposition(deps.db(), string(body.source, "來源"), string(body.reason, "原因代碼"), disposition) };
});

async function write(request: Request, route: string, call: (body: Body) => Promise<unknown>): Promise<Response> {
  if (request.headers.has("origin") || request.headers.has("sec-fetch-site")) return answer(403, { error: "browser_request", message: "不允許的來源" });
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return answer(415, { error: "content_type", message: "請求格式不正確" });
  const text = await readCapped(request, BODY_LIMIT);
  if (text === null) return answer(413, { error: "too_large", message: "請求內容過大" });
  return run(route, async () => {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new InvalidAction("請求格式不正確");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new InvalidAction("請求格式不正確");
    return call(body as Body);
  });
}

function itemsOf(body: Body): (Body & { id: number; token: string })[] {
  const items: unknown[] = Array.isArray(body.items) ? body.items : [];
  const valid = items.filter((i): i is Body & { id: number; token: string } => {
    const item = i as Body | null;
    return typeof item === "object" && item !== null && Number.isInteger(item.id) && (item.id as number) > 0 && (item.id as number) < 2 ** 31 && typeof item.token === "string";
  });
  if (!items.length || items.length > MAX_ITEMS || valid.length !== items.length || new Set(valid.map((i) => i.id)).size !== items.length) throw new InvalidAction("回饋欄位不符");
  return valid;
}

function integer(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value)) throw new InvalidAction(`${field}需為整數`);
  return value as number;
}

/** A missing field is refused, not read as empty: an empty note would replace the stored one. */
function string(value: unknown, field: string): string {
  if (typeof value !== "string") throw new InvalidAction(`${field}需為文字`);
  return value;
}
