import type { PgDb } from "@/db/pg/client";
import { SKIP_REASONS } from "@/db/pg/schema";
import type { FeedbackState, Settings } from "@/modules/evaluation/public";
import { deleteApplication, listingId, writeApplication, writeFeedback, writeMailDisposition, writeSettings, writeSkipReason } from "@/services/pages";
import { Conflict, InvalidAction, InvalidSettings, NotFound } from "@/platform/errors";
import { guardedForm, messagePage, NO_STORE, safePath } from "./guard";

// The page writes (Postgres since plan step 3c): feedback, applications and the discovery settings. Each takes a
// urlencoded form that passed guardedForm, calls the service's write unit, and answers 303 back to
// the page with a fixed notice code, or a short page with the status the error class maps to.

/** `db` is called inside the error handling, so a missing DATABASE_URL is a 500 page too. */
export type WriteDeps = { db: () => PgDb; now: () => Date };

/** The notice codes a write sends back; the page maps each to its text (never free text from the URL). */
export const NOTICES = { saved: "已加入收藏", unsaved: "已取消收藏", skipped: "已略過", restored: "已恢復待看", undone: "已復原", reasoned: "已記下略過原因",
  applied: "已儲存投遞紀錄", unapplied: "已移除投遞紀錄", settings: "篩選設定已儲存，清單會依新設定排序",
  retried: "已排入下次每日收案重讀", dismissed: "已略過這類被拒的信", unchanged: "沒有可變更的信（可能已處理過）" } as const;
export type Notice = keyof typeof NOTICES;

/** The buttons a page shows: the feedback each one saves and the notice it answers with. */
const FEEDBACK: Record<string, { value: FeedbackState; notice: Notice }> = {
  interested: { value: "interested", notice: "saved" }, unsave: { value: "neutral", notice: "unsaved" },
  skipped: { value: "skipped", notice: "skipped" }, restore: { value: "neutral", notice: "restored" },
};

/** A listing in a form or an undo link: its id, the token shown, the state to write and, for a skip an undo brings back, its reason. */
export type Item = { id: number; token: string; state: FeedbackState; reason?: (typeof SKIP_REASONS)[number] | null };
const STATES: Record<string, FeedbackState> = { n: "neutral", i: "interested", s: "skipped" };
const MAX_ITEMS = 50; // a list page's cards, so a folded group always fits

export const itemText = (i: Item) => `${i.id}.${i.token}.${i.state[0]}${i.state === "skipped" && i.reason ? `-${i.reason}` : ""}`;
/** Between the items of an undo link: a character no item has. */
export const UNDO_SEPARATOR = "~";
const ITEM = new RegExp(`^([1-9][0-9]{0,9})\\.([0-9]{1,9})\\.([nis])(?:(?<=s)-(${SKIP_REASONS.join("|")}))?$`);
/** The items of an undo link or a form's fields; null when any part is not one. */
export function itemsOf(texts: readonly string[]): Item[] | null {
  const items = texts.map((t) => ITEM.exec(t));
  if (!items.length || items.length > MAX_ITEMS || items.some((m) => !m) || new Set(items.map((m) => m![1])).size !== items.length) return null;
  return items.map((m) => ({ id: Number(m![1]), token: m![2], state: STATES[m![3]], reason: SKIP_REASONS.find((r) => r === m![4]) }));
}

/** Writes the changes and goes to `to`; the list page there gets what an undo would write back. */
async function change(deps: WriteDeps, items: Item[], to: string, notice: Notice): Promise<Response> {
  const done = await writeFeedback(deps.db(), items, deps.now());
  return seeOther(to, notice, notice === "undone" ? [] : done.map((d) => ({ id: d.id, token: String(d.revision), state: d.was, reason: d.wasReason })));
}

export async function handleFeedback(request: Request, id: string, deps: WriteDeps): Promise<Response> {
  return write(request, deps, async (form, back) => {
    const action = form.get("value") ?? "", token = form.get("token");
    if (!Object.hasOwn(FEEDBACK, action) || token === null) throw new InvalidAction("回饋欄位不符");
    // `next`, when given, is where a saved write goes on; a refused one still returns to `back`, to try again.
    return change(deps, [{ id: listingId(id), token, state: FEEDBACK[action].value }], safePath(form.get("next") ?? back), FEEDBACK[action].notice);
  });
}

/** Several listings at once: skipping a folded group, or undoing the last write. All of them change, or none. */
export async function handleFeedbackItems(request: Request, deps: WriteDeps): Promise<Response> {
  return write(request, deps, async (form, back) => {
    const items = itemsOf(form.getAll("item")), notice = form.get("value");
    if (!items || (notice !== "skipped" && notice !== "undone") || (notice === "skipped" && items.some((i) => i.state !== "skipped"))) throw new InvalidAction("回饋欄位不符");
    return change(deps, items, back, notice);
  });
}

/** Why the listings just skipped were skipped. The undo stays on offer. */
export async function handleSkipReason(request: Request, deps: WriteDeps): Promise<Response> {
  return write(request, deps, async (form, back) => {
    const items = itemsOf(form.getAll("item")), reason = SKIP_REASONS.find((r) => r === form.get("reason"));
    if (!items || !reason) throw new InvalidAction("略過原因不符");
    await writeSkipReason(deps.db(), items, reason);
    return seeOther(back, "reasoned", items);
  });
}

/** Saves or removes the person's own application record of one job. */
export async function handleApplication(request: Request, id: string, deps: WriteDeps): Promise<Response> {
  return write(request, deps, async (form, back) => {
    const revision = integer(form.get("revision") ?? "", "紀錄版本"), action = form.get("action");
    if (action === "remove") await deleteApplication(deps.db(), id, revision);
    else if (action === "save") {
      await writeApplication(deps.db(), id, revision, { status: form.get("status") ?? "", appliedOn: form.get("applied_on") ?? "", note: form.get("note") ?? "" }, deps.now());
    } else throw new InvalidAction("投遞紀錄欄位不符");
    return seeOther(back, action === "remove" ? "unapplied" : "applied");
  });
}

export async function handleSettings(request: Request, deps: WriteDeps): Promise<Response> {
  return write(request, deps, async (form, back) => {
    // Syntax only: validSettings() (in saveSettings) is the one place that checks ranges and categories.
    const hours = form.get("max_weekly_hours") ?? "", hourly = form.get("min_hourly_usd") ?? "";
    const settings = {
      maxWeeklyHours: hours.trim() === "" ? null : integer(hours, "每週工時上限"),
      minFixedTwd: integer(form.get("min_fixed_twd") ?? "", "固定專案最低預算"),
      minHourlyUsd: hourly.trim() === "" ? null : integer(hourly, "最低時薪"),
      categories: form.getAll("categories") as Settings["categories"][number][],
    };
    await writeSettings(deps.db(), integer(form.get("revision") ?? "", "設定版本"), settings);
    return seeOther(back, "settings");
  });
}

/** /sources/retry and /sources/dismiss: one source's rejected mail of one reason, re-read next run or dismissed. */
export async function handleMailDisposition(request: Request, disposition: "retry" | "dismissed", deps: WriteDeps): Promise<Response> {
  return write(request, deps, async (form, back) => {
    const changed = await writeMailDisposition(deps.db(), form.get("source") ?? "", form.get("reason") ?? "", disposition);
    return seeOther(back, changed === 0 ? "unchanged" : disposition === "retry" ? "retried" : "dismissed");
  });
}

async function write(request: Request, deps: WriteDeps, run: (form: URLSearchParams, back: string) => Promise<Response>): Promise<Response> {
  const form = await guardedForm(request);
  if (form instanceof Response) return form;
  const back = safePath(form.get("back"));
  try {
    return await run(form, back);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof Conflict) {
      console.warn(`page write conflict: ${message}`);
      return messagePage(409, message, back);
    }
    if (e instanceof NotFound) return messagePage(404, "找不到這筆職缺", "/");
    // Only the person's input is a 400; any other error (a corrupt row) is a 500 below.
    if (e instanceof InvalidAction || e instanceof InvalidSettings) return messagePage(400, message, back);
    console.error(`page write failed: ${e instanceof Error ? e.stack ?? message : message}`);
    // A connection that dropped after COMMIT was sent may still have written.
    return messagePage(500, "結果未知，請重新載入確認是否已儲存", back);
  }
}

function integer(value: string, field: string): number {
  if (!/^-?[0-9]{1,15}$/.test(value.trim())) throw new InvalidAction(`${field}需為整數`);
  return Number(value.trim());
}

function seeOther(back: string, notice: Notice, undo: Item[] = []): Response {
  const url = new URL(back, "http://page.invalid");
  url.searchParams.set("notice", notice);
  url.searchParams.delete("undo");
  url.searchParams.delete("at");
  // Only the list page offers it: a detail page has the opposite button in place.
  // `at` repeats the card the page opens at: a server never sees the hash, and giving a reason returns there too.
  if (undo.length && url.pathname === "/") {
    url.searchParams.set("undo", undo.map(itemText).join(UNDO_SEPARATOR));
    const at = /^#listing-([1-9][0-9]{0,9})$/.exec(url.hash)?.[1];
    if (at) url.searchParams.set("at", at);
  }
  return new Response(null, { status: 303, headers: { ...NO_STORE, location: url.pathname + url.search + url.hash } });
}
