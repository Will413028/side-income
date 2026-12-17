// Reads `{ source, pages }` JSON from stdin and replays it through `collectSource` against DATABASE_URL.
// Writes no `run_sources` row and prints counts only, never listing text.
//   DATABASE_URL=… pnpm tsx scripts/ingest-source-stdin.ts <source>
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { schema } from "../src/db/pg/client";
import { ingestSourceFromPages, MAX_STDIN_BYTES, parseRecordedPages } from "../src/services/replay-fetcher";

const [source, ...rest] = process.argv.slice(2);
if (!source || rest.length) throw new Error("usage: ingest-source-stdin.ts <source>");
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must be set");

async function readStdinCapped(maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.byteLength;
    if (size > maxBytes) throw new Error(`replay: stdin exceeded ${maxBytes} bytes`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks, size).toString("utf-8");
}

const raw = await readStdinCapped(MAX_STDIN_BYTES);
const pages = parseRecordedPages(raw, source);
const pool = new Pool({ connectionString: url, max: 1 });
try {
  const db = drizzle(pool, { schema });
  const run = await ingestSourceFromPages(db, source, pages);
  console.log(
    JSON.stringify(
      {
        source: run.source,
        seen: run.seen,
        examined: run.examined,
        rejected: run.rejected,
        truncated: run.truncated,
        stored: run.stored,
        requests: run.requests,
        intake: run.intake,
      },
      null,
      2,
    ),
  );
} finally {
  await pool.end();
}
