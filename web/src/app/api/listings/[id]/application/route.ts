import { getPgDb } from "@/db/pg/client";
import { postApplication } from "../../../../_lib/api";

export const POST = async (request: Request, { params }: { params: Promise<{ id: string }> }) => postApplication(request, (await params).id, { db: getPgDb, now: () => new Date() });
