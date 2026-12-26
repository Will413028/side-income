import { getPgDb } from "@/db/pg/client";
import { withPageLog } from "../../_lib/page-log";
import { handleSkipReason } from "../../_lib/writes";

export async function POST(request: Request) {
  return withPageLog("POST /feedback/reason", () => handleSkipReason(request, { db: getPgDb, now: () => new Date() }));
}
