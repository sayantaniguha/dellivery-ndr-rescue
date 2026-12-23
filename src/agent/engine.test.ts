import { and, eq } from "drizzle-orm";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../db/client.js";
import { timelineEvents, tmsWrites } from "../db/schema.js";
import { ManualClock } from "../lib/manualClock.js";
import { ingestNdr } from "../ndr/ingest.js";
import { ensureAccount } from "../tms/accounts.js";
import { TmsClient } from "../tms/client.js";
import { FakeTms, fakeNdr } from "../tms/fakeTms.js";
import { SlidingWindowLimiter } from "../tms/rateLimiter.js";
import type { NdrEvent } from "../tms/types.js";
import { ConversationEngine, openingLanguage } from "./engine.js";
import { registerEvalRoutes } from "./evalRoutes.js";

const SECRET = "test-secret-at-least-32-characters-long";

let database: Database;
beforeAll(async () => {
  database = await openDatabase("pglite:memory");
}, 30_000);
afterAll(() => database?.close());

let seq = 0;
async function setup(overrides: Partial<NdrEvent> = {}) {
  const clock = new ManualClock(); // Tue 22 Dec 2026, 10:00 IST
  const n = ++seq;
  const event = fakeNdr(n, overrides);
  const tms = new FakeTms({ clock }).seed([event]);
  const client = new TmsClient({
    baseUrl: "https://tms.test",
    apiKey: "test-key",
    limiter: new SlidingWindowLimiter(28, 60_000, clock),
    clock,
    fetch: tms.fetch,
    random: () => 0.5,
  });
  const accountId = await ensureAccount(database.db, `engine-key-${n}`, SECRET);
  const engine = new ConversationEngine({ db: database.db, clientFor: async () => client, clock });
  const { row } = await ingestNdr(database.db, accountId, event, "eval");
  const started = await engine.start(row, "eval");
  const say = (text: string) => engine.handleMessage(started.conversationId, text);
  const timeline = async () =>
    (await database.db.select({ type: timelineEvents.type }).from(timelineEvents).where(and(eq(timelineEvents.tmsAccountId, accountId), eq(timelineEvents.awb, event.awb)))).map((e) => e.type);
  return { tms, engine, started, say, awb: event.awb, timeline, client };
}

describe("conversation engine", () => {
  it("books a re-attempt only after the customer confirms", async () => {
    const { tms, started, say, awb, timeline } = await setup();
    expect(started.messages[0]).toContain("Plum");

    const [confirm] = await say("tomorrow evening please");
    expect(confirm).toContain("Wed, 23 Dec");
    expect(tms.shipment(awb)!.next_attempt).toBeNull();

    const [done] = await say("yes correct");
    expect(done).toMatch(/^Done/);
    expect(tms.shipment(awb)!.next_attempt).toEqual({ date: "2026-12-23", slot: "evening" });
    expect(await timeline()).toEqual(expect.arrayContaining(["CUSTOMER_CONFIRMED", "TMS_WRITE_CONFIRMED", "RESOLVED"]));
  });

  it("books once when the TMS applies a write but the response is lost", async () => {
    const { tms, say, awb, timeline } = await setup();
    await say("kal subah");
    tms.failNext("lost-response");
    const [done] = await say("haan sahi hai");
    expect(done).toMatch(/^Ho gaya/);
    expect(tms.countEvents(awb, "REATTEMPT_SCHEDULED")).toBe(1);
    expect(await timeline()).toContain("DUPLICATE_PREVENTED");
  });

  it("checks the pincode before writing an address", async () => {
    const { tms, say, awb } = await setup({ reason_code: "ADDRESS_ISSUE", customer: { name: "Asha Rao", phone: "9000000001", preferred_language: "en" } });
    const [bad] = await say("Flat 4B, Lake View Apartments, near Forum Mall, pincode 41100");
    expect(bad).toContain("6 digits");
    const [unserviceable] = await say("pincode 999999");
    expect(unserviceable).toContain("don't deliver to pincode 999999");
    const [confirm] = await say("411045");
    expect(confirm).toContain("Forum Mall");
    await say("yes");
    expect(tms.shipment(awb)!.address).toMatchObject({ pincode: "411045", landmark: "Forum Mall" });
  });

  it("opts out on STOP and never replies again", async () => {
    const { tms, say, awb } = await setup();
    const [ack] = await say("STOP");
    expect(ack).toContain("won't get any more messages");
    expect(tms.shipment(awb)!.opted_out).toBe(true);
    expect(await say("tomorrow morning")).toEqual([]);
  });

  it("doesn't promise a discount and doesn't write anything", async () => {
    const { tms, say, awb } = await setup({ reason_code: "COD_NOT_READY" });
    const [reply] = await say("can you give some discount?");
    expect(reply).toContain("can't offer discounts");
    expect(tms.shipment(awb)!.timeline.map((t) => t.event)).not.toContain("PAYMENT_LINK_SENT");
  });

  it("switches to prepaid and sends the payment link from the TMS", async () => {
    const { tms, say, awb } = await setup({ reason_code: "COD_NOT_READY" });
    await say("I'll pay online");
    const [done] = await say("yes");
    expect(done).toContain(tms.shipment(awb)!.payment_link!);
    expect(tms.shipment(awb)!.payment_mode).toBe("PREPAID_PENDING");
  });

  it("returns the parcel after a confirmed refusal", async () => {
    const { tms, say, awb } = await setup({ reason_code: "CUSTOMER_REFUSED" });
    await say("I never ordered this");
    await say("yes");
    expect(tms.shipment(awb)!.status).toBe("RTO_CONFIRMED");
  });

  it("keeps the write in the outbox when the TMS is down, and tells the customer", async () => {
    const { tms, say } = await setup();
    await say("tomorrow afternoon");
    tms.failNext("500", "500", "500", "500", "500", "500");
    const [reply] = await say("yes");
    expect(reply).toContain("updating");
    const [row] = await database.db.select().from(tmsWrites).where(eq(tmsWrites.action, "reattempt")).orderBy(tmsWrites.id);
    expect(row).toBeDefined();
  });

  it("opens in the customer's language, or guesses from the city", () => {
    expect(openingLanguage({ preferredLanguage: "ta" }, "Pune")).toBe("ta");
    expect(openingLanguage({ preferredLanguage: null }, "Chennai")).toBe("ta");
    expect(openingLanguage({ preferredLanguage: null }, "Lucknow")).toBe("hinglish");
    expect(openingLanguage({ preferredLanguage: null }, "Pune")).toBe("en");
  });
});

describe("test endpoints", () => {
  async function app() {
    const clock = new ManualClock();
    const event = fakeNdr(++seq + 1000);
    const tms = new FakeTms({ clock }).seed([event]);
    const clientForKey = (apiKey: string) =>
      new TmsClient({ baseUrl: "https://tms.test", apiKey, limiter: new SlidingWindowLimiter(28, 60_000, clock), clock, fetch: tms.fetch, random: () => 0.5 });
    const engine = new ConversationEngine({ db: database.db, clientFor: async () => clientForKey("test-key"), clock });
    const server = Fastify();
    registerEvalRoutes(server, { db: database.db, engine, appSecret: SECRET, clientForKey });
    return { server, awb: event.awb, tms };
  }

  it("starts a conversation with the caller's key and replies after the write", async () => {
    const { server, awb, tms } = await app();
    const start = await server.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb, tms_api_key: "test-key" } });
    expect(start.statusCode).toBe(201);
    const { conversation_id, messages } = start.json();
    expect(messages[0].text).toContain("Plum");

    // Asking again returns the same conversation.
    const again = await server.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb, tms_api_key: "test-key" } });
    expect(again.json().conversation_id).toBe(conversation_id);

    await server.inject({ method: "POST", url: `/api/eval/conversations/${conversation_id}/messages`, payload: { text: "day after tomorrow morning" } });
    const done = await server.inject({ method: "POST", url: `/api/eval/conversations/${conversation_id}/messages`, payload: { text: "yes" } });
    expect(done.json().messages[0].text).toMatch(/^Done/);
    expect(tms.shipment(awb)!.next_attempt).toEqual({ date: "2026-12-24", slot: "morning" });
  });

  it("answers 404 for an unknown AWB or conversation and 400 for a bad key", async () => {
    const { server, awb } = await app();
    const unknown = await server.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "DLVT999999", tms_api_key: "test-key" } });
    expect(unknown.statusCode).toBe(404);
    const badKey = await server.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb, tms_api_key: "not-a-real-key" } });
    expect(badKey.statusCode).toBe(400);
    const noConv = await server.inject({ method: "POST", url: "/api/eval/conversations/conv_nope/messages", payload: { text: "hi" } });
    expect(noConv.statusCode).toBe(404);
  });
});
