import { and, eq, gt, gte, inArray, isNull, not, or, sql } from "drizzle-orm";
import { union } from "drizzle-orm/pg-core";
import type { PgDb } from "@/db/pg/client";
import { listingApplications, listingFeedback, listings } from "@/db/pg/schema";
import { excluded, freshTenths, type FeedbackState, type RankFacts, type Settings } from "./rank";

// The daily picks: at most PICKS jobs worth reading today, chosen by rules over the title, the pay and the
// place. They only choose what is put first: a job left out is still in the candidates, and what a listing
// does not say is asked, never assumed. Nothing is stored: a job acted on today keeps its place in the
// count, so the list ends when all of them are handled instead of refilling.

export const PICKS = 10;
const RECENT_DAYS = 14;
/** How many skipped jobs of the wrong field must share a title word before the picks avoid it. */
export const LEARN_AFTER = 3;
const MIN_FIT = 5;
const DAY_MS = 86_400_000, TAIPEI_MS = 8 * 3_600_000;

export type PickRow = RankFacts & {
  id: number; source: string; title: string; company: string | null; description: string | null; kind: string | null; currency: string | null;
  budgetMin: number | null; budgetMax: number | null; location: string | null; taiwanEligible: boolean | null; firstSeenAt: Date;
  feedback: FeedbackState; feedbackAt: Date | null; skipReason: string | null;
  /** The day of the person's application (YYYY-MM-DD, Taiwan); null without one. */
  appliedOn: string | null;
  /** Recent and shown by its source, as a pick must be; a job acted on is read whatever its age. */
  eligible: boolean;
};
export type Pick = { id: number; why: string; ask: string };

const word = (...words: string[]) => new RegExp(`(?<![a-z0-9])(?:${words.join("|")})(?![a-z0-9])`, "i");
const AI = word("ai", "llms?", "rag", "agents?", "agentic", "chatbots?", "gpt", "claude", "mcp", "n8n", "automation"), AI_ZH = /自動化|自动化|智能|智慧代理|聊天機器人|聊天机器人/;
const BACKEND = word("back-?end", "apis?", "python", "golang", "fastapi", "full[- ]?stack", "java", "postgres(?:ql)?", "typescript", "next\\.?js", "integrations?"), BACKEND_ZH = /後端|后端|全端|全栈|串接|爬蟲|爬虫|系統|系统/;
const BUILDS = word("engineers?", "developers?", "development", "build", "programmers?", "contractors?"), BUILDS_ZH = /工程師|工程师|開發|开发/;
/** Titles that name another job, even when the text around them is about AI or APIs. */
const OTHER_WORK = word("marketing", "marketers?", "sales", "partners?", "partnership", "promotion", "creative", "designers?", "logo", "videos?", "copywriter", "writer", "seo", "wordpress", "shopify",
  "interview", "mentorship", "manager", "administrator", "recruiter", "scada", "firmware", "bdm", "sell", "php", "providers?"), OTHER_WORK_ZH = /設計師|行銷|業務|美編|剪輯/;
/** Words that say a posting without a kind is still part-time or contract work. */
const PART_TIME = word("part[- ]time", "contract(?:or|ors)?", "freelancers?", "freelance"), PART_TIME_ZH = /兼職|兼职|接案|外包|外發/;
/** What rules a job out wherever it is open to, and what does unless the office is in Taiwan. */
const NEVER = word("full[- ]time", "jlpt"), IN_OFFICE = word("on-?site", "hybrid"), IN_TAIWAN = word("taiwan", "taipei");
/** A place that makes working from Taiwan unlikely, unless the listing also names an open one. */
const UNLIKELY = word("india", "pakistan", "bangladesh", "bengaluru", "bangalore", "hyderabad", "mumbai", "pune", "chennai", "nigeria", "philippines", "romania", "poland", "brazil", "us only", "uk only", "eu only");
const OPEN_PLACE = word("worldwide", "anywhere", "global", "taiwan", "taipei", "apac", "asia"), OPEN_PLACE_ZH = /台灣|臺灣|台北|臺北/;

/** US dollars per unit, rounded (set by hand, 2026-12): only for a floor, never shown as an amount. */
const USD: Record<string, number> = { USD: 1, USDC: 1, USDT: 1, EUR: 1.1, GBP: 1.3, AUD: 0.65, CAD: 0.72, NZD: 0.58, SGD: 0.76, HKD: 0.128, TWD: 0.031, INR: 0.0115, JPY: 0.0066, CNY: 0.14 };

/** The upper pay in USD, or null when the listing gives no usable amount or its currency is not in the table. */
function payUsd(r: Of<"currency" | "budgetMin" | "budgetMax">): number | null {
  const amount = r.budgetMax ?? r.budgetMin, rate = r.currency ? USD[r.currency.toUpperCase()] : undefined;
  return amount === null || amount <= 0 || rate === undefined ? null : amount * rate;
}
type Of<K extends keyof PickRow> = { [P in K]: PickRow[P] };

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Postings of one source and company with the same job name and the same opening text: one job posted once
 * per field or city. Shown together, never merged (D18); a short text is not enough to tell.
 */
export function similarKey(r: Of<"id" | "source" | "title" | "company" | "description">): string {
  const opening = squash(r.description ?? "").slice(0, 80);
  if (opening.length < 60) return `#${r.id}`;
  return [r.source, squash(r.company ?? ""), jobName(r.title), opening].join("\n");
}
const ROLE = word("engineers?", "developers?", "programmers?", "designers?", "analysts?", "scientists?", "architects?", "managers?", "writers?", "specialists?", "consultants?"), ROLE_ZH = /工程師|工程师|設計師|设计师|分析師|分析师|開發者|开发者/;
/**
 * The title up to its field or city, when that part names a role; otherwise the whole title. Missing a group
 * only shows more cards, while a wrong one would skip another job, so anything unclear is not grouped.
 */
function jobName(title: string): string {
  const name = squash(title), head = name.split(/[,(（|｜–—:：]| - /)[0].trim();
  return ROLE.test(head) || ROLE_ZH.test(head) ? head : name;
}

/** A title's words without the skills every pick is chosen by ("full-stack" is one skill, not "full" and "stack"). */
const titleWords = (title: string) => new Set([AI, BACKEND, BUILDS].reduce((t, skill) => t.replace(new RegExp(skill.source, "gi"), " "), title).toLowerCase().match(/[a-z][a-z0-9+#.]{2,}/g) ?? []);
const GENERIC = word("and", "for", "the", "with", "senior", "junior", "lead", "staff", "remote", "freelance", "contract", "part", "time", "software", "needed", "expert", "task", "creation", "web", "app", "platform", "website", "project");

/** Title words of the jobs skipped as the wrong field: on at least LEARN_AFTER separate jobs, and on none saved. */
export function wrongFieldWords(rows: readonly PickRow[]): Set<string> {
  const saved = new Set(rows.filter((r) => r.feedback === "interested").flatMap((r) => [...titleWords(r.title)]));
  const jobs = new Map<string, Set<string>>();
  for (const r of rows) {
    if (r.feedback !== "skipped" || r.skipReason !== "field") continue;
    for (const w of titleWords(r.title)) {
      if (saved.has(w) || GENERIC.test(w)) continue;
      jobs.set(w, (jobs.get(w) ?? new Set()).add(similarKey(r)));
    }
  }
  return new Set([...jobs].filter(([, keys]) => keys.size >= LEARN_AFTER).map(([w]) => w));
}

const found = (title: string, ...patterns: RegExp[]) => patterns.flatMap((p) => title.match(new RegExp(p.source, "gi")) ?? []);
const aiWords = (title: string) => found(title, AI, AI_ZH), backendWords = (title: string) => found(title, BACKEND, BACKEND_ZH);

/** More for a pay that is given, and more again for a larger one: a small fixed price rarely covers the work. */
function payPoints(r: PickRow, usd: number | null): number {
  if (usd === null) return 0;
  if (r.kind !== "fixed") return 400;
  return usd >= 1000 ? 400 : usd >= 500 ? 250 : usd >= 200 ? 50 : 0;
}

/**
 * How well the title fits, or null when a rule keeps the job out of the picks. `fresh` is the clock for
 * freshness: one instant for the whole day, so no job changes its place as the hours pass.
 */
function fit(r: PickRow, s: Settings, now: Date, fresh: Date, avoid: ReadonlySet<string>): number | null {
  if (!r.eligible || excluded(r, s, now) || r.kind === "full_time") return null;
  if (OTHER_WORK.test(r.title) || OTHER_WORK_ZH.test(r.title)) return null;
  if (r.kind === null && !PART_TIME.test(`${r.title} ${r.description ?? ""}`) && !PART_TIME_ZH.test(`${r.title} ${r.description ?? ""}`)) return null;
  const place = `${r.title} ${r.location ?? ""}`;
  if (NEVER.test(place) || (IN_OFFICE.test(place) && !IN_TAIWAN.test(place) && !OPEN_PLACE_ZH.test(place))) return null;
  if (UNLIKELY.test(place) && r.taiwanEligible !== true && !OPEN_PLACE.test(place) && !OPEN_PLACE_ZH.test(place)) return null;
  if ([...titleWords(r.title)].some((w) => avoid.has(w))) return null;
  const usd = payUsd(r);
  if (usd !== null && r.kind === "hourly" && s.minHourlyUsd != null && usd < s.minHourlyUsd) return null;
  if (usd !== null && r.kind === "fixed" && usd < s.minFixedTwd * USD.TWD) return null;
  const points = (aiWords(r.title).length ? 3 : 0) + (backendWords(r.title).length ? 3 : 0) + (BUILDS.test(r.title) || BUILDS_ZH.test(r.title) ? 2 : 0);
  if (points < MIN_FIT) return null;
  return points * 100 + payPoints(r, usd) + (r.kind === null ? 0 : 100) + freshTenths(r.publishedAt, fresh) + (r.taiwanEligible === true ? 100 : 0);
}

function explain(r: PickRow, s: Settings, day: Date): Pick {
  const usd = payUsd(r), fresh = freshTenths(r.publishedAt, day);
  const why = [
    `職稱提到 ${[...new Map([...aiWords(r.title).slice(0, 2), ...backendWords(r.title).slice(0, 2)].map((w) => [w.toLowerCase(), w])).values()].join("、")}`,
    usd !== null && r.kind === "hourly" && s.minHourlyUsd != null && "時薪上限達到你的門檻",
    usd !== null && r.kind === "fixed" && "預算上限達到你的門檻",
    fresh === 100 ? "兩天內發布" : fresh === 60 && "一週內發布",
  ];
  const ask = [
    usd === null && "報酬多少",
    r.kind === null && "是不是兼職或接案",
    r.kind === "fixed" && "工作範圍和這個預算合不合",
    r.taiwanEligible !== true && "台灣能不能接",
    r.weeklyHours === null && "每週要幾小時",
  ];
  return { id: r.id, why: why.filter(Boolean).join("，"), ask: ask.filter(Boolean).slice(0, 2).join("、") };
}

/** 00:00 today in Taiwan. */
const startOfDay = (now: Date) => new Date(Math.floor((now.getTime() + TAIPEI_MS) / DAY_MS) * DAY_MS - TAIPEI_MS);
/** When the person acted on it: a save or skip, and the day they applied (editing the record later does not move it). */
const actedAt = (r: PickRow): number[] => [
  ...(r.feedback !== "neutral" && r.feedbackAt ? [r.feedbackAt.getTime()] : []),
  ...(r.appliedOn ? [Date.parse(`${r.appliedOn}T00:00:00+08:00`)] : []),
];

/**
 * Today's picks still to handle, and how many of today's were handled. One job per group of similar postings;
 * a group with a save, a skip or an application is handled, and leaves for good after that day.
 */
export function choosePicks(rows: readonly PickRow[], s: Settings, now: Date): { picks: Pick[]; handled: number } {
  const today = startOfDay(now).getTime(), endOfDay = new Date(today + DAY_MS);
  const avoid = wrongFieldWords(rows.filter((r) => r.feedbackAt !== null && r.feedbackAt.getTime() < today));
  const groups = new Map<string, PickRow[]>();
  for (const r of rows) {
    const key = similarKey(r), group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  const chosen = [...groups.values()].flatMap((group) => {
    const acted = group.flatMap(actedAt);
    if (acted.some((at) => at < today)) return [];
    const best = group.flatMap((row) => { const score = fit(row, s, actedAt(row).length ? startOfDay(now) : now, endOfDay, avoid); return score === null ? [] : [{ row, score }]; })
      .sort((a, b) => b.score - a.score || b.row.firstSeenAt.getTime() - a.row.firstSeenAt.getTime() || b.row.id - a.row.id)[0];
    return best ? [{ ...best, handled: acted.length > 0 }] : [];
  }).sort((a, b) => b.score - a.score || b.row.firstSeenAt.getTime() - a.row.firstSeenAt.getTime() || b.row.id - a.row.id).slice(0, PICKS);
  return { picks: chosen.filter((c) => !c.handled).map((c) => explain(c.row, s, endOfDay)), handled: chosen.filter((c) => c.handled).length };
}

/**
 * The recent jobs the picks choose from, and every job acted on (what is handled and what was learned). A
 * UNION of ids, not an OR, as in list.ts shownWhere: measured in production at 42,863 rows, 8 ms against 40.
 */
export async function readPickRows(db: PgDb, now: Date): Promise<PickRow[]> {
  const today = startOfDay(now), since = new Date(today.getTime() - RECENT_DAYS * DAY_MS);
  const recent = and(eq(listings.opportunityType, "job"), listings.sourceKept, not(listings.hardExcluded),
    // One that left its source today stays eligible: if it was handled, it keeps its place in today's count.
    or(isNull(listings.goneAt), gte(listings.goneAt, today)), gt(sql`coalesce(${listings.publishedAt}, ${listings.firstSeenAt})`, since));
  const rows = await db.select({
    id: listings.id, source: listings.source, title: listings.title, company: listings.company, description: sql<string | null>`left(${listings.description}, 400)`,
    kind: listings.kind, currency: listings.currency, budgetMin: listings.budgetMin, budgetMax: listings.budgetMax, location: listings.location,
    taiwanEligible: listings.taiwanEligible, firstSeenAt: listings.firstSeenAt, fingerprint: listings.fingerprint, weeklyHours: listings.weeklyHours,
    category: listings.category, categoryScore: listings.categoryScore, hardExcluded: listings.hardExcluded, confirmedBase: listings.confirmedBase,
    fixedTwdMax: listings.fixedTwdMax, publishedAt: listings.publishedAt, deadlineAt: listings.deadlineAt, goneAt: listings.goneAt,
    feedback: listingFeedback.state, feedbackAt: listingFeedback.updatedAt, skipReason: listingFeedback.skipReason,
    appliedOn: listingApplications.appliedOn, eligible: sql<boolean>`coalesce(${recent}, false)`,
  }).from(listings).leftJoin(listingFeedback, eq(listingFeedback.listingId, listings.id)).leftJoin(listingApplications, eq(listingApplications.listingId, listings.id))
    .where(and(eq(listings.opportunityType, "job"), inArray(listings.id, union(
      db.select({ id: listings.id }).from(listings).where(recent),
      db.select({ id: listingFeedback.listingId }).from(listingFeedback).where(inArray(listingFeedback.state, ["interested", "skipped"])),
      db.select({ id: listingApplications.listingId }).from(listingApplications),
    ))));
  return rows.flatMap(({ goneAt, ...r }) => {
    const row = { ...r, feedback: r.feedback ?? "neutral" } as PickRow;
    return goneAt === null || actedAt(row).length ? [row] : [];
  });
}
