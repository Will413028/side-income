import { getPgDb } from "@/db/pg/client";
import { postFeedback } from "../../_lib/api";

export const POST = (request: Request) => postFeedback(request, { db: getPgDb, now: () => new Date() });
