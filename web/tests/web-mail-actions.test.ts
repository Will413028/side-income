import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgDb } from "@/db/pg/client";
import { mailMessages } from "@/db/pg/schema";
import { postRejectedMail } from "@/app/_lib/api";
import { sourcesPage } from "@/services/pages";
import { freshPg } from "./helpers/pg";

// Plan step 7b: the two writes on rejected mail, grouped by source and reason.

let db: PgDb, close: () => Promise<void>;
beforeAll(async () => ({ db, close } = await freshPg()));
afterAll(async () => close());
beforeEach(async () => {
  await db.execute(sql`truncate mail_messages`);
  const row = (n: number, reason: string, source = "jobbank104") =>
    ({ source, recipient: "box@example.resend.app", messageId: `m${n}`, status: "rejected" as const, reason, checkedAt: new Date("2026-11-17T01:00:00Z") });
  await db.insert(mailMessages).values([row(1, "104_incomplete_digest"), row(2, "104_incomplete_digest"), row(3, "body_too_large"), row(4, "tasker_body", "tasker"), row(5, "message_gone")]);
});

const send = async (disposition: string, reason: string, source = "jobbank104") => {
  const res = await postRejectedMail(new Request("http://side-income:3000/api/sources/rejected-mail", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source, reason, disposition }),
  }), { db: () => db, now: () => new Date() });
  return { status: res.status, changed: ((await res.json()) as { changed?: number }).changed };
};
const dispositions = async () => Object.fromEntries((await db.select().from(mailMessages)).map((r) => [r.messageId, r.disposition]));

describe("rejected mail actions", () => {
  it("retry marks one source's messages of one reason and says how many changed", async () => {
    expect(await send("retry", "104_incomplete_digest")).toEqual({ status: 200, changed: 2 });
    expect(await dispositions()).toEqual({ m1: "retry", m2: "retry", m3: "none", m4: "none", m5: "none" });
  });

  it("dismiss takes the group out of the page's count", async () => {
    expect(await send("dismissed", "body_too_large")).toEqual({ status: 200, changed: 1 });
    const view = await sourcesPage(db, new Date());
    expect(view.rejectedMail.map((g) => [g.source, g.reason, g.open, g.retry])).toEqual([["jobbank104", "104_incomplete_digest", 2, 0], ["jobbank104", "message_gone", 1, 0], ["tasker", "tasker_body", 1, 0]]);
  });

  it("shows each group's oldest rejected message age, so a stuck group is visible before Resend drops it", async () => {
    await db.insert(mailMessages).values({ source: "jobbank104", recipient: "box@example.resend.app", messageId: "m6", status: "rejected", reason: "104_incomplete_digest", disposition: "retry", checkedAt: new Date("2026-11-10T01:00:00Z") });
    const view = await sourcesPage(db, new Date("2026-11-20T03:00:00Z"));
    const group = view.rejectedMail.find((g) => g.reason === "104_incomplete_digest");
    expect(group?.oldestDays).toBe(10);
    expect(view.rejectedMail.find((g) => g.reason === "tasker_body")?.oldestDays).toBe(3);
  });

  it("refuses an unknown or non-mail source and an unknown reason with 400, changing nothing", async () => {
    for (const [reason, source] of [["104_incomplete_digest", "jobicy"], ["104_incomplete_digest", "nope"], ["not_a_reason"], ["104_incomplete_digest", "tasker"], ["message_gone"]] as [string, string?][]) {
      expect((await send("retry", reason, source)).status, `${reason} ${source}`).toBe(400);
    }
    expect(Object.values(await dispositions())).toEqual(["none", "none", "none", "none", "none"]);
  });

  it("a write that changes nothing (a stale tab, a double submit) says so", async () => {
    await send("dismissed", "tasker_body", "tasker");
    expect(await send("dismissed", "tasker_body", "tasker")).toEqual({ status: 200, changed: 0 });
  });
});
