import { getPgDb } from "@/db/pg/client";
import { withPageLog } from "../_lib/page-log";
import { handleFeedbackItems } from "../_lib/writes";

export async function POST(request: Request) {
  return withPageLog("POST /feedback", () => handleFeedbackItems(request, { db: getPgDb, now: () => new Date() }));
}
