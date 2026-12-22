/** Exponential backoff with full jitter: random(0, min(cap, base * 2^attempt)). */
export function backoffMs(attempt: number, baseMs = 500, capMs = 8_000, random = Math.random): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.floor(random() * ceiling);
}

/**
 * Parse a Retry-After header: either delay-seconds ("12") or an HTTP date.
 * Returns milliseconds to wait, or undefined if the header is missing or unreadable.
 */
export function parseRetryAfter(header: string | null | undefined, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.ceil(Number(trimmed) * 1000);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now);
}

/** Statuses worth retrying: the TMS is flaky (500s) and rate-limited (429). 4xx are answers. */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}
