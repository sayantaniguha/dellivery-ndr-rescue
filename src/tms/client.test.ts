import { describe, expect, it } from "vitest";
import { ManualClock } from "../lib/manualClock.js";
import { routeForLogs, TmsClient } from "./client.js";
import { isAmbiguousWriteFailure, TmsHttpError, TmsNetworkError, TmsResponseShapeError } from "./errors.js";
import { FakeTms } from "./fakeTms.js";
import { idempotencyKey } from "./idempotency.js";
import { SlidingWindowLimiter } from "./rateLimiter.js";
import type { NdrEvent } from "./types.js";

function makeNdr(i: number, overrides: Partial<NdrEvent> = {}): NdrEvent {
  return {
    ndr_id: `NDRT${String(i).padStart(5, "0")}`,
    awb: `DLVT${String(100000 + i)}`,
    brand: "Plum",
    reason_code: "CUSTOMER_NOT_REACHABLE",
    courier_remark: "Phone switched off, no answer at door",
    attempt_no: 1,
    attempted_at: "2026-12-21T10:00:00.000Z",
    payment_mode: "COD",
    cod_amount: 499,
    customer: { name: "Test Customer", phone: "9000000000", preferred_language: null },
    address: { line1: "12, MG Road", city: "Pune", pincode: "411001" },
    items: [{ sku: "SKU1", name: "Kurta", qty: 1 }],
    ...overrides,
  };
}

function setup(opts: { events?: number; maxRetries?: number; limit?: number } = {}) {
  const clock = new ManualClock(); // Tue 22 Dec 2026, 10:00 IST
  const tms = new FakeTms({ clock }).seed(Array.from({ length: opts.events ?? 3 }, (_, i) => makeNdr(i + 1)));
  const limiter = new SlidingWindowLimiter(opts.limit ?? 28, 60_000, clock);
  const client = new TmsClient({
    baseUrl: "https://tms.test",
    apiKey: "test-key",
    limiter,
    clock,
    fetch: tms.fetch,
    maxRetries: opts.maxRetries ?? 5,
    random: () => 0.5,
  });
  return { clock, tms, client, limiter };
}

const AWB = "DLVT100001";
const booking = { date: "2026-12-23", slot: "morning" as const, note: "customer asked" };
const key = idempotencyKey("NDRT00001", "reattempt", booking);

describe("TmsClient reads", () => {
  it("retries a random 500 and then succeeds", async () => {
    const { tms, client } = setup();
    tms.failNext("500");
    const ship = await client.getShipment(AWB);
    expect(ship.status).toBe("NDR");
    expect(tms.requests.map((r) => r.outcome)).toEqual([500, 200]);
  });

  it("retries network errors", async () => {
    const { tms, client } = setup();
    tms.failNext("network", "network");
    await expect(client.checkPincode("411001")).resolves.toMatchObject({ valid: true, serviceable: true });
    expect(tms.requests).toHaveLength(3);
  });

  it("does not retry 4xx answers", async () => {
    const { tms, client } = setup();
    await expect(client.getShipment("NOPE")).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(tms.requests).toHaveLength(1);
  });

  it("honours 429 Retry-After by pausing the key", async () => {
    const { tms, client, clock } = setup();
    const start = clock.now();
    tms.failNext("429");
    await client.getShipment(AWB);
    expect(clock.now() - start).toBeGreaterThanOrEqual(1_000);
    expect(tms.requests.map((r) => r.outcome)).toEqual([429, 200]);
  });

  it("walks every page of the feed (the TMS caps pages at 50)", async () => {
    const { client } = setup({ events: 120 });
    const pages = [];
    for await (const page of client.iterateNdrPages({ perPage: 200 })) pages.push(page);
    expect(pages.map((p) => p.data.length)).toEqual([50, 50, 20]);
    expect(new Set(pages.flatMap((p) => p.data.map((e) => e.ndr_id))).size).toBe(120);
  });

  it("stays under the TMS rate limit during a long sweep: zero 429s", async () => {
    const { client, tms } = setup({ events: 2000 });
    let count = 0;
    for await (const page of client.iterateNdrPages()) count += page.data.length;
    expect(count).toBe(2000);
    expect(tms.requests.filter((r) => r.outcome === 429)).toHaveLength(0);
  });

  it("never puts a pincode in log lines", async () => {
    const { tms, clock, limiter } = setup();
    const lines: string[] = [];
    const record = (o: object, m: string) => lines.push(m + JSON.stringify(o));
    const logged = new TmsClient({
      baseUrl: "https://tms.test",
      apiKey: "test-key",
      limiter,
      clock,
      fetch: tms.fetch,
      logger: { warn: record, debug: record },
    });
    tms.failNext("500"); // also exercise the warn path
    await logged.checkPincode("560038");
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain("560038");
    expect(routeForLogs("/v1/pincodes/560038")).toBe("/v1/pincodes/:pincode");
    expect(routeForLogs("/v1/ndr?awb=DLV1&page=1")).toBe("/v1/ndr?awb=DLV1&page=1");
  });

  it("rejects a 2xx body that doesn't match the expected shape", async () => {
    const clock = new ManualClock();
    const client = new TmsClient({
      baseUrl: "https://tms.test",
      apiKey: "k",
      limiter: new SlidingWindowLimiter(28, 60_000, clock),
      clock,
      fetch: async () => new Response(JSON.stringify({ hello: "world" }), { status: 200 }),
    });
    await expect(client.getShipment(AWB)).rejects.toBeInstanceOf(TmsResponseShapeError);
    // On a write, a 2xx with an odd body probably landed: callers must verify, not re-send blindly.
    const err = await client.write("rto", AWB, { reason: "x" }, "k").catch((e: unknown) => e);
    expect(isAmbiguousWriteFailure(err)).toBe(true);
  });
});

describe("TmsClient writes", () => {
  it("schedules a re-attempt and reports a first-time write", async () => {
    const { tms, client } = setup();
    const res = await client.write("reattempt", AWB, booking, key);
    expect(res.data.status).toBe("REATTEMPT_SCHEDULED");
    expect(res.replayed).toBe(false);
    expect(tms.countEvents(AWB, "REATTEMPT_SCHEDULED")).toBe(1);
  });

  it.each(["lost-response", "lost-connection"] as const)(
    "books exactly once when the TMS applies a write but the response is lost (%s)",
    async (fault) => {
      const { tms, client } = setup();
      tms.failNext(fault);
      const res = await client.write("reattempt", AWB, booking, key);

      expect(res.attempts).toBe(2);
      expect(res.replayed).toBe(true); // second attempt was answered from the TMS idempotency cache
      expect(tms.countEvents(AWB, "REATTEMPT_SCHEDULED")).toBe(1);
      expect(new Set(tms.requests.map((r) => r.idempotencyKey))).toEqual(new Set([key]));
    },
  );

  it("shows why keys must be fixed: a new key per retry double-books", async () => {
    const { tms, client } = setup();
    await client.write("reattempt", AWB, booking, "random-key-1");
    await client.write("reattempt", AWB, booking, "random-key-2");
    expect(tms.countEvents(AWB, "REATTEMPT_SCHEDULED")).toBe(2);
  });

  it("reports an ambiguous failure when retries run out, so the caller keeps the key", async () => {
    const { tms, client } = setup({ maxRetries: 2 });
    tms.failNext("500", "500", "500");
    const err = await client.write("reattempt", AWB, booking, key).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TmsHttpError);
    expect(isAmbiguousWriteFailure(err)).toBe(true);
    expect((err as TmsHttpError).attempts).toBe(3);
    expect(tms.countEvents(AWB, "REATTEMPT_SCHEDULED")).toBe(0);

    // Later retry with the same key (e.g. from the outbox) books exactly once.
    await client.write("reattempt", AWB, booking, key);
    expect(tms.countEvents(AWB, "REATTEMPT_SCHEDULED")).toBe(1);
  });

  it("treats a network failure after retries as ambiguous too", async () => {
    const { tms, client } = setup({ maxRetries: 1 });
    tms.failNext("network", "network");
    const err = await client.write("rto", AWB, { reason: "not ordered" }, "k-rto").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TmsNetworkError);
    expect(isAmbiguousWriteFailure(err)).toBe(true);
  });

  it("surfaces TMS validation errors (422) without retrying", async () => {
    const { tms, client } = setup();
    const err = await client
      .write("reattempt", AWB, { date: "2026-12-30", slot: "morning" }, "k-bad")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TmsHttpError);
    expect((err as TmsHttpError).isValidation).toBe(true);
    expect((err as TmsHttpError).code).toBe("BAD_DATE");
    expect(isAmbiguousWriteFailure(err)).toBe(false);
    expect(tms.requests).toHaveLength(1);
  });

  it("returns the payment link when switching to prepaid", async () => {
    const { client } = setup();
    const res = await client.write("payment-mode", AWB, { mode: "prepaid" }, "k-pay");
    expect(res.data.payment_mode).toBe("PREPAID_PENDING");
    expect(res.data.payment_link).toMatch(/^https:\/\//);
  });
});
