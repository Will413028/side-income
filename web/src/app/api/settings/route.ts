import { getPgDb } from "@/db/pg/client";
import { postSettings, readSettings } from "../../_lib/api";

export const dynamic = "force-dynamic";

export const GET = () => readSettings({ db: getPgDb, now: () => new Date() });
export const POST = (request: Request) => postSettings(request, { db: getPgDb, now: () => new Date() });
