import { getPgDb } from "@/db/pg/client";
import { readListing } from "../../../_lib/api";

export const dynamic = "force-dynamic";

export const GET = async (_: Request, { params }: { params: Promise<{ id: string }> }) => readListing((await params).id, { db: getPgDb, now: () => new Date() });
