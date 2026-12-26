// Fetches a page source from the local host using its connector (plain tier) and prints `{ source, pages }`
// JSON to stdout for posting to the app (`/sources/unstop/pages`; docs/operations.md). Summary counts go to
// stderr only; never logs listing text.
//   pnpm tsx scripts/fetch-source-stdout.ts <source>
import { recordSourcePages } from "../src/services/replay-fetcher";

const [source, ...rest] = process.argv.slice(2);
if (!source || rest.length) throw new Error("usage: fetch-source-stdout.ts <source>");

const recorded = await recordSourcePages(source);
process.stderr.write(
  `${JSON.stringify({
    source: recorded.source,
    seen: recorded.seen,
    rejected: recorded.rejected,
    truncated: recorded.truncated,
    requests: recorded.requests,
    pages: Object.keys(recorded.pages).length,
  })}\n`,
);
process.stdout.write(`${JSON.stringify({ source: recorded.source, pages: recorded.pages })}\n`);
