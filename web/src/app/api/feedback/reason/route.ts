import { getPgDb } from "@/db/pg/client";
import { postSkipReason } from "../../../_lib/api";

export const POST = (request: Request) => postSkipReason(request, { db: getPgDb, now: () => new Date() });
