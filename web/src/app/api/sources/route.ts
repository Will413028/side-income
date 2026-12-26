import { getPgDb } from "@/db/pg/client";
import { readSources } from "../../_lib/api";

export const dynamic = "force-dynamic";

export const GET = () => readSources({ db: getPgDb, now: () => new Date() });
