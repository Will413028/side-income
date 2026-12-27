// What every write of the JSON API and the Unstop import shares: response headers and a bounded body.
// Tailscale and the VM's Docker network decide who reaches the app (self-hosted plan D0).

/** Headers on every response, refusals included. */
export const NO_STORE = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;

/** The largest body an API write reads, in bytes. */
export const BODY_LIMIT = 16 * 1024;

/** The body as text, or null once it passes `limit` bytes (counted as read, whatever was declared). */
export async function readCapped(request: Request, limit: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
}
