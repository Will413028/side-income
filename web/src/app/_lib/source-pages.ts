import type { PgDb } from "@/db/pg/client";
import { SourceError } from "@/modules/sources/public";
import { FetchError } from "@/platform/fetch";
import { ingestSourceFromPages, MAX_PAYLOAD_BYTES, parseRecordedPages } from "@/services/replay-fetcher";
import { NO_STORE, readCapped } from "./guard";

// The pages of a source that blocks the VM, read on a residential host and posted here by a script (opportunity
// types plan step 6f). Tailscale decides who reaches the app, as for every write. No page posts to it, so a
// request with the headers a browser adds to every POST is refused, this site's own included; JSON only, which
// another site could not send without a preflight either. One fixed source: nothing else can be fed this way.

const SOURCE = "unstop";
const answer = (status: number, body: unknown) => Response.json(body, { status, headers: NO_STORE });

export async function handleUnstopPages(request: Request, deps: { db: () => PgDb; now: () => Date }): Promise<Response> {
  if (request.headers.has("origin") || request.headers.has("sec-fetch-site")) return answer(403, { error: "browser_request" });
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return answer(415, { error: "content_type" });
  const declared = request.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MAX_PAYLOAD_BYTES)) return answer(413, { error: "too_large" });
  const body = await readCapped(request, MAX_PAYLOAD_BYTES);
  if (body === null) return answer(413, { error: "too_large" });
  let pages: Record<string, string>;
  try {
    pages = parseRecordedPages(body, SOURCE);
  } catch {
    return answer(400, { error: "bad_payload" });
  }
  try {
    const { source, seen, examined, rejected, truncated, stored, requests, intake } = await ingestSourceFromPages(deps.db(), SOURCE, pages, deps.now());
    return answer(200, { source, seen, examined, rejected, truncated, stored, requests, intake });
  } catch (e) {
    // Names only: a message can carry listing text.
    const kind = e instanceof FetchError || e instanceof SourceError ? e.kind : null;
    console.error(`source pages failed: ${SOURCE} ${kind ?? (e instanceof Error ? e.name : "error")}`);
    return kind ? answer(422, { error: kind }) : answer(500, { error: "internal" });
  }
}
