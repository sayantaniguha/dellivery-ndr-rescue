import { createHash } from "node:crypto";
import type { WriteAction } from "./types.js";

/** JSON with object keys sorted, so the same payload always hashes the same way. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

/**
 * The Idempotency-Key for one business action on one NDR.
 *
 * The sandbox replays a repeated key and re-applies a write sent with a new key (three
 * re-attempt calls with different keys produced three bookings). So the key is derived from
 * WHAT we are doing (NDR + action + outcome), not from WHEN we send it. Every retry, after a
 * timeout, a crash or a restart, sends the identical key.
 */
export function idempotencyKey(ndrId: string, action: WriteAction, payload: unknown): string {
  const digest = createHash("sha256").update(stableStringify(payload)).digest("hex").slice(0, 16);
  return `ndr-rescue:${ndrId}:${action}:${digest}`;
}
