import { describe, expect, it } from "vitest";
import { idempotencyKey, stableStringify } from "./idempotency.js";

describe("idempotencyKey", () => {
  const payload = { date: "2026-12-23", slot: "morning" };

  it("is identical for the same action, whatever the key order or call time", () => {
    const a = idempotencyKey("NDR1", "reattempt", payload);
    const b = idempotencyKey("NDR1", "reattempt", { slot: "morning", date: "2026-12-23" });
    expect(a).toBe(b);
    expect(a).toMatch(/^ndr-rescue:NDR1:reattempt:[0-9a-f]{16}$/);
  });

  it("differs when the NDR, action or outcome differs", () => {
    const base = idempotencyKey("NDR1", "reattempt", payload);
    expect(idempotencyKey("NDR2", "reattempt", payload)).not.toBe(base);
    expect(idempotencyKey("NDR1", "rto", payload)).not.toBe(base);
    expect(idempotencyKey("NDR1", "reattempt", { ...payload, slot: "evening" })).not.toBe(base);
  });
});

describe("stableStringify", () => {
  it("sorts nested keys and drops undefined", () => {
    expect(stableStringify({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[2,{"y":2,"z":1}]},"b":1}');
  });
});
