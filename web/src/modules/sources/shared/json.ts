import { SourceError } from "../types";

// Small readers of decoded JSON values that several connectors share (merged in plan step 5b from
// per-connector copies).

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** A JSON object (not null, not an array). */
export const isObject = <V = unknown>(v: unknown): v is Record<string, V> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Python truthiness of a JSON value, as the old readers judged flags such as `deleted` or `alpha2 or name`. */
export const truthy = (v: unknown) =>
  v !== undefined && v !== null && v !== false && v !== 0 && v !== "" && !(Array.isArray(v) && !v.length) && !(isObject(v) && !Object.keys(v).length);

/** Length in code points, as Python's len() counted (JavaScript's length counts UTF-16 units). */
export const codePoints = (s: string) => [...s].length;

/** Trimmed text of at most `max` code points, or null (unknown) for anything else. */
export const textOr = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() && codePoints(v) <= max ? v.trim() : null);

/** A UTF-8 JSON body; `what` (`<source>: page`) names it in the refusal. */
export function decodeJson(body: Uint8Array, what: string): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new SourceError(`${what} is not JSON`);
  }
}
