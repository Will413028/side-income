import { describe, expect, it } from "vitest";
import { choosePicks, LEARN_AFTER, PICKS, type PickRow } from "./picks";
import { DEFAULT_SETTINGS } from "./list";

const now = new Date("2026-12-27T02:00:00Z"); // 10:00 in Taiwan
const settings = { ...DEFAULT_SETTINGS, minHourlyUsd: 20 };
let id = 0;
const row = (changes: Partial<PickRow> = {}): PickRow => ({
  id: ++id, source: "x", title: "Python API developer", company: null, description: null, kind: "contract", currency: null, budgetMin: null, budgetMax: null,
  location: null, taiwanEligible: null, firstSeenAt: now, fingerprint: `f${id}`, weeklyHours: null, category: "後端／API", categoryScore: 75, hardExcluded: false,
  confirmedBase: 0, fixedTwdMax: null, publishedAt: now, deadlineAt: null, feedback: "neutral", feedbackAt: null, skipReason: null, appliedOn: null, eligible: true, ...changes,
});
const picked = (...rows: PickRow[]) => choosePicks(rows, settings, now).picks.map((p) => p.id);
const acted = (at: string, feedback: "skipped" | "interested" = "skipped") => ({ feedback, feedbackAt: new Date(at) });

describe("daily picks", () => {
  it.each<[string, Partial<PickRow>]>([
    ["another job around AI", { title: "AI Marketing Developer" }],
    ["an hourly pay under the floor", { kind: "hourly", currency: "USD", budgetMin: 8, budgetMax: 15 }],
    ["an hourly pay under the floor in another currency", { kind: "hourly", currency: "INR", budgetMin: 750, budgetMax: 1250 }],
    ["a place Taiwan is unlikely to work from", { title: "Python API developer (Remote - Pakistan)" }],
    ["a full-time title", { title: "Python API developer (Full-Time)" }],
    ["a full-time title open worldwide", { title: "Full-time Python API engineer (Worldwide)" }],
    ["a posting that does not say it is part-time", { kind: null }],
    ["a passed deadline", { deadlineAt: new Date("2026-12-26T00:00:00Z") }],
  ])("leaves out %s", (_, changes) => expect(picked(row(changes))).toEqual([]));

  it("keeps what is not known and asks about it", () => {
    const { picks } = choosePicks([row({ kind: "hourly", currency: "XYZ", budgetMax: 1 })], settings, now);
    expect(picks[0]).toMatchObject({ why: "職稱提到 Python、API，兩天內發布", ask: "報酬多少、台灣能不能接" });
    expect(picked(row({ kind: null, title: "Part-time Python API developer" }))).toHaveLength(1);
    expect(picked(row({ title: "Python API developer, India or Worldwide" }))).toHaveLength(1);
  });

  it("keeps a hybrid job in Taiwan and leaves out one elsewhere", () => {
    expect(picked(row({ location: "Taipei (Hybrid)" }))).toHaveLength(1);
    expect(picked(row({ location: "Singapore (Hybrid)" }))).toEqual([]);
  });

  it("puts a well-paid job before a small one", () => {
    const small = row({ kind: "fixed", currency: "USD", budgetMin: 30, budgetMax: 250 }), paid = row({ kind: "hourly", currency: "USD", budgetMin: 25, budgetMax: 50 });
    expect(picked(small, paid)).toEqual([paid.id, small.id]);
  });

  it("ends the day at ten: what was handled today is counted, not replaced", () => {
    const rows = Array.from({ length: PICKS + 5 }, () => row());
    const first = choosePicks(rows, settings, now).picks.map((p) => p.id);
    expect(first).toHaveLength(PICKS);
    const after = (n: number) => rows.map((r) => (first.slice(0, n).includes(r.id) ? { ...r, ...acted("2026-12-27T01:00:00Z") } : r));
    expect(choosePicks(after(3), settings, now)).toMatchObject({ handled: 3, picks: first.slice(3).map((i) => ({ id: i })) });
    expect(choosePicks(after(PICKS), settings, now)).toEqual({ handled: PICKS, picks: [] });
    // The next day in Taiwan (16:00 UTC) the handled ones are gone and the rest come up.
    expect(choosePicks(after(PICKS), settings, new Date("2026-12-27T16:00:00Z")).picks).toHaveLength(5);
  });

  it("keeps the day's list as the hours pass and jobs age", () => {
    const at = (iso: string) => new Date(iso);
    const aging = row({ publishedAt: at("2026-12-25T04:00:00Z") }), rows = [aging, ...Array.from({ length: PICKS }, () => row({ publishedAt: at("2026-12-22T00:00:00Z") }))];
    const ids = (when: string) => choosePicks(rows, settings, at(when)).picks.map((p) => p.id);
    expect(ids("2026-12-27T01:00:00Z")).toEqual(ids("2026-12-27T15:00:00Z"));
  });

  it("does not spend a place on a job that could not be a pick, and leaves out one applied to", () => {
    const rows = Array.from({ length: PICKS }, () => row());
    expect(choosePicks([row({ ...acted("2026-12-27T01:00:00Z"), eligible: false }), ...rows], settings, now)).toMatchObject({ handled: 0, picks: { length: PICKS } });
    const applied = row({ appliedOn: "2026-12-20" });
    // Also when it is skipped today: the application is from an earlier day.
    for (const r of [applied, { ...applied, ...acted("2026-12-27T01:00:00Z") }]) expect(choosePicks([r, ...rows], settings, now)).toMatchObject({ handled: 0, picks: { length: PICKS } });
    expect(choosePicks([row({ appliedOn: "2026-12-27" })], settings, now)).toEqual({ handled: 1, picks: [] });
  });

  it("gives similar postings one place, and none once one of them was skipped", () => {
    const description = "Competitive pay per accepted task. About the work: we are looking for software engineers with real depth in the field.";
    const one = (field: string, changes: Partial<PickRow> = {}) => row({ title: `AI Software Engineer, ${field}`, description, ...changes });
    expect(picked(one("Physics"), one("Networks"))).toHaveLength(1);
    expect(picked(one("Physics", acted("2026-12-20T00:00:00Z")), one("Networks"))).toEqual([]);
    expect(picked(one("Physics"), row({ title: "AI Data Engineer, Physics", description }))).toHaveLength(2);
    for (const [a, b] of [["(Remote) Python API developer", "(Remote) Rust API developer"], ["Contract: Python API developer", "Contract: Rust API developer"],
      ["Remote contract: Python API developer", "Remote contract: Rust API developer"], ["[Java] Backend developer", "[Golang] Backend developer"]]) {
      expect(picked(row({ title: a, description }), row({ title: b, description })), a).toHaveLength(2);
    }
    expect(picked(row({ description: "Short" }), row({ description: "Short" }))).toHaveLength(2);
  });

  it("learns a wrong field from separate skips, not from one repeated posting or a word on a saved job", () => {
    const skip = (n: number, changes: Partial<PickRow> = {}) => Array.from({ length: n }, () => row({ title: "Blockchain Python developer", ...acted("2026-12-20T00:00:00Z"), skipReason: "field", ...changes }));
    const next = row({ title: "Blockchain API developer" }), of = (...rows: PickRow[]) => picked(...rows, next).includes(next.id);
    expect(of(...skip(LEARN_AFTER - 1))).toBe(true);
    expect(of(...skip(LEARN_AFTER))).toBe(false);
    expect(of(...skip(LEARN_AFTER, { skipReason: "pay" }))).toBe(true);
    expect(of(...skip(LEARN_AFTER, { description: "x".repeat(100) }))).toBe(true);
    expect(of(...skip(LEARN_AFTER), row({ title: "Blockchain developer", ...acted("2026-12-20T00:00:00Z", "interested") }))).toBe(true);
    expect(picked(...skip(LEARN_AFTER, { title: "Full Stack Blockchain Developer" }), row({ title: "Full Stack Python Developer" }))).toHaveLength(1);
    // The words every pick has are never learned, or a few skips would empty the page.
    expect(picked(...skip(LEARN_AFTER), row())).toHaveLength(1);
  });
});
