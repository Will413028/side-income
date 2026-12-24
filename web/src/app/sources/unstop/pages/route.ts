import { getPgDb } from "@/db/pg/client";
import { withPageLog } from "../../../_lib/page-log";
import { handleUnstopPages } from "../../../_lib/source-pages";

export async function POST(request: Request) {
  return withPageLog("POST /sources/unstop/pages", () => handleUnstopPages(request, { db: getPgDb, now: () => new Date() }));
}
