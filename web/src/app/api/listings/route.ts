import { getPgDb } from "@/db/pg/client";
import { readList } from "../../_lib/api";

export const dynamic = "force-dynamic";

export const GET = (request: Request) => readList(request.url, { db: getPgDb, now: () => new Date() });
