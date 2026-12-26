import { getPgDb } from "@/db/pg/client";
import { postRejectedMail } from "../../../_lib/api";

export const POST = (request: Request) => postRejectedMail(request, { db: getPgDb, now: () => new Date() });
