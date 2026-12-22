import { describe, expect, it } from "vitest";
import { backoffMs, isRetryableStatus, parseRetryAfter } from "./retry.js";

describe("backoffMs", () => {
  it("grows exponentially up to the cap, with jitter below the ceiling", () => {
    expect(backoffMs(0, 500, 8_000, () => 0.999)).toBe(499);
    expect(backoffMs(3, 500, 8_000, () => 0.999)).toBe(3_996);
    expect(backoffMs(10, 500, 8_000, () => 0.999)).toBe(7_992);
    expect(backoffMs(4, 500, 8_000, () => 0)).toBe(0);
  });
});

describe("parseRetryAfter", () => {
  it("reads delay-seconds", () => {
    expect(parseRetryAfter("12")).toBe(12_000);
    expect(parseRetryAfter("1.5")).toBe(1_500);
  });
  it("reads an HTTP date", () => {
    const now = Date.parse("2026-12-22T10:00:00Z");
    expect(parseRetryAfter("Tue, 22 Dec 2026 10:00:30 GMT", now)).toBe(30_000);
  });
  it("returns undefined for missing or junk headers", () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("soon")).toBeUndefined();
  });
});

describe("isRetryableStatus", () => {
  it("retries 429 and 5xx, never other 4xx", () => {
    expect([429, 500, 502, 503].every(isRetryableStatus)).toBe(true);
    expect([400, 401, 404, 409, 422].some(isRetryableStatus)).toBe(false);
  });
});
