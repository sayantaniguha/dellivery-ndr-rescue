import { describe, expect, it } from "vitest";
import { ManualClock } from "../lib/manualClock.js";
import { LimiterRegistry, SlidingWindowLimiter } from "./rateLimiter.js";

describe("SlidingWindowLimiter", () => {
  it("never allows more than N requests in any 60 s window", async () => {
    const clock = new ManualClock();
    const limiter = new SlidingWindowLimiter(28, 60_000, clock);
    const start = clock.now();
    const grantedAt = await Promise.all(Array.from({ length: 60 }, () => limiter.acquire("read")));

    expect(grantedAt).toHaveLength(60);
    expect(grantedAt.slice(0, 28).every((t) => t === start)).toBe(true);
    expect(grantedAt[28]).toBe(start + 60_000);
    for (let i = 0; i < grantedAt.length; i++) {
      const inWindow = grantedAt.filter((t) => t > grantedAt[i]! - 60_000 && t <= grantedAt[i]!).length;
      expect(inWindow).toBeLessThanOrEqual(28);
    }
  });

  it("serves writes before reads before background work when the window is full", async () => {
    const clock = new ManualClock();
    const limiter = new SlidingWindowLimiter(1, 60_000, clock);
    await limiter.acquire("read"); // fills the window
    const order: string[] = [];
    const p = [
      limiter.acquire("background").then(() => order.push("background")),
      limiter.acquire("read").then(() => order.push("read")),
      limiter.acquire("write").then(() => order.push("write")),
    ];
    await Promise.all(p);
    expect(order).toEqual(["write", "read", "background"]);
  });

  it("keeps a quarter of the window free of background work for chats", async () => {
    // A clock that never moves, so whatever waits keeps waiting.
    const frozen = { now: () => 1_000, sleep: () => new Promise<void>(() => {}) };
    const limiter = new SlidingWindowLimiter(28, 60_000, frozen);
    await Promise.all(Array.from({ length: 21 }, () => limiter.acquire("background")));
    void limiter.acquire("background"); // the 22nd poll request has to wait for the next window...
    expect(await limiter.acquire("write")).toBe(1_000); // ...but a customer write mid-sweep goes through
    expect(limiter.pending).toBe(1);
  });

  it("pauses the whole key after a 429 Retry-After", async () => {
    const clock = new ManualClock();
    const limiter = new SlidingWindowLimiter(28, 60_000, clock);
    const start = clock.now();
    limiter.pauseFor(12_000);
    expect(await limiter.acquire("write")).toBe(start + 12_000);
  });
});

describe("LimiterRegistry", () => {
  it("keeps a separate budget per API key", () => {
    const reg = new LimiterRegistry(28);
    expect(reg.for("key-a")).toBe(reg.for("key-a"));
    expect(reg.for("key-a")).not.toBe(reg.for("key-b"));
  });
});
