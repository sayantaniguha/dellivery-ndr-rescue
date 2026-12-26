import { and, eq } from "drizzle-orm";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../db/client.js";
import { conversations, messages, timelineEvents, tmsWrites } from "../db/schema.js";
import { ManualClock } from "../lib/manualClock.js";
import { ingestNdr } from "../ndr/ingest.js";
import { ensureAccount } from "../tms/accounts.js";
import { TmsClient } from "../tms/client.js";
import { FakeTms, fakeNdr } from "../tms/fakeTms.js";
import { SlidingWindowLimiter } from "../tms/rateLimiter.js";
import type { NdrEvent } from "../tms/types.js";
import { ConversationEngine, MAX_WRITE_ROUNDS, openingLanguage } from "./engine.js";
import { registerEvalRoutes } from "./evalRoutes.js";

const SECRET = "test-secret-at-least-32-characters-long";

let database: Database;
beforeAll(async () => {
  database = await openDatabase("pglite:memory");
}, 30_000);
afterAll(() => database?.close());

let seq = 0;
async function setup(overrides: Partial<NdrEvent> = {}, start?: number) {
  const clock = new ManualClock(start); // default: Tue 22 Dec 2026, 10:00 IST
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
  // Tests share one database: each engine only gets a client for its own account.
  const clientFor = async (id: number) => (id === accountId ? client : Promise.reject(new Error("other test's account")));
  const engine = new ConversationEngine({ db: database.db, clientFor, clock });
  const { row } = await ingestNdr(database.db, accountId, event, "eval");
  const started = await engine.start(row, "eval");
  const say = (text: string) => engine.handleMessage(started.conversationId, text);
  const timeline = async () =>
    (await database.db.select({ type: timelineEvents.type }).from(timelineEvents).where(and(eq(timelineEvents.tmsAccountId, accountId), eq(timelineEvents.awb, event.awb)))).map((e) => e.type);
  const conversationId = started.conversationId;
  const lastBot = async () => {
    const rows = await database.db.select({ text: messages.text, author: messages.author }).from(messages).where(eq(messages.conversationId, conversationId)).orderBy(messages.id);
    return rows.at(-1)!;
  };
  const state = async () => (await database.db.select({ state: conversations.state }).from(conversations).where(eq(conversations.id, conversationId)))[0]!.state;
  const write = async (action: string) =>
    (await database.db.select().from(tmsWrites).where(and(eq(tmsWrites.conversationId, conversationId), eq(tmsWrites.action, action as never))))[0]!;
  const templates = async () =>
    (await database.db.select({ meta: messages.meta }).from(messages).where(and(eq(messages.conversationId, conversationId), eq(messages.author, "bot"))).orderBy(messages.id)).map(
      (m) => (m.meta as { template: string }).template,
    );
  return { tms, engine, started, say, awb: event.awb, timeline, client, clock, lastBot, state, write, templates };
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

describe("retrying writes the TMS didn't answer", () => {
  const down = Array<"500">(6).fill("500"); // more than the client's own retries

  it("books the re-attempt later and tells the customer", async () => {
    const { tms, engine, say, awb, clock, lastBot, state } = await setup();
    await say("tomorrow afternoon");
    tms.failNext(...down);
    expect((await say("yes"))[0]).toContain("updating");
    expect(await state()).toBe("WRITING");

    await engine.retryDueWrites(); // not due yet
    expect(tms.shipment(awb)!.next_attempt).toBeNull();
    clock.advance(60_000);
    await engine.retryDueWrites();
    expect(tms.shipment(awb)!.next_attempt).toEqual({ date: "2026-12-23", slot: "afternoon" });
    expect(await state()).toBe("RESOLVED");
    expect((await lastBot()).text).toMatch(/^Done. Your delivery is booked for Wed, 23 Dec/);
  });

  it("stays quiet when the write lands while the desk has the chat", async () => {
    const { tms, engine, say, awb, clock, lastBot, state, started } = await setup();
    await say("tomorrow afternoon");
    tms.failNext(...down);
    await say("yes");
    await engine.takeOver(started.conversationId, "ritu");
    clock.advance(60_000);
    await engine.retryDueWrites();
    expect(tms.shipment(awb)!.next_attempt).toEqual({ date: "2026-12-23", slot: "afternoon" });
    expect(await state()).toBe("RESOLVED");
    expect((await lastBot()).author).toBe("system"); // the takeover note, no bot message after it
  });

  it("confirms a write the TMS applied but never answered, without booking twice", async () => {
    const { tms, engine, say, awb, clock, timeline, write } = await setup();
    await say("I don't want it");
    tms.failNext("lost-response", ...down.slice(1));
    await say("yes");
    clock.advance(60_000);
    await engine.retryDueWrites();
    expect(tms.shipment(awb)!.status).toBe("RTO_CONFIRMED");
    expect((await write("rto")).status).toBe("confirmed");
    expect(await timeline()).toContain("DUPLICATE_PREVENTED");
  });

  it("gives up after a few rounds and hands the conversation to the desk", async () => {
    const { tms, engine, say, clock, lastBot, state, write, timeline } = await setup();
    await say("tomorrow morning");
    tms.failNext(...Array<"500">(6 * MAX_WRITE_ROUNDS).fill("500"));
    await say("yes");
    for (let i = 0; i < MAX_WRITE_ROUNDS; i++) {
      clock.advance(15 * 60_000);
      await engine.retryDueWrites();
    }
    expect((await write("reattempt")).status).toBe("failed");
    expect(await state()).toBe("HANDED_TO_OPS");
    expect((await lastBot()).text).toContain("colleague");
    expect(await timeline()).toEqual(expect.arrayContaining(["TMS_WRITE_FAILED", "HANDED_TO_OPS"]));
  });

  it("still finishes the write after a STOP, but sends nothing", async () => {
    const { tms, engine, say, awb, clock, lastBot, state } = await setup();
    await say("tomorrow evening");
    tms.failNext(...down);
    await say("yes");
    await say("STOP");
    const before = await lastBot();
    clock.advance(60_000);
    await engine.retryDueWrites();
    expect(tms.shipment(awb)!.next_attempt).toEqual({ date: "2026-12-23", slot: "evening" });
    expect(await state()).toBe("OPTED_OUT");
    expect(await lastBot()).toEqual(before);
  });
});

describe("customers who go quiet", () => {
  const MIN = 60_000;

  it("get one reminder after 30 minutes, then the desk takes over", async () => {
    const { engine, clock, templates, lastBot, state, timeline } = await setup();
    clock.advance(29 * MIN);
    await engine.runDueWork();
    expect(await templates()).toEqual(["opening"]);

    clock.advance(1 * MIN);
    await engine.runDueWork();
    expect((await lastBot()).text).toBe("Hi again, just checking about your Plum order. Please reply here when you can.");

    clock.advance(120 * MIN);
    await engine.runDueWork();
    clock.advance(24 * 60 * MIN);
    await engine.runDueWork();
    expect(await templates()).toEqual(["opening", "reminder", "handoff"]);
    expect(await state()).toBe("HANDED_TO_OPS");
    expect(await timeline()).toEqual(expect.arrayContaining(["REMINDER_SENT", "HANDED_TO_OPS"]));
  });

  it("go to the desk on the next silence once the reminder has been used", async () => {
    const { engine, clock, say, templates } = await setup();
    clock.advance(30 * MIN);
    await engine.runDueWork();
    await say("tomorrow"); // asks for the slot
    clock.advance(60 * MIN);
    await engine.runDueWork();
    expect(await templates()).toEqual(["opening", "reminder", "ask_slot"]);
    clock.advance(60 * MIN);
    await engine.runDueWork();
    expect(await templates()).toEqual(["opening", "reminder", "ask_slot", "handoff"]);
  });

  it("aren't messaged between 9 PM and 9 AM", async () => {
    const { engine, clock, templates } = await setup({}, Date.UTC(2026, 11, 22, 15, 0)); // 8:30 PM IST
    clock.advance(31 * MIN);
    await engine.runDueWork();
    expect(await templates()).toEqual(["opening"]);
    clock.advance(12 * 60 * MIN); // 9:01 AM next day
    await engine.runDueWork();
    expect(await templates()).toEqual(["opening", "reminder"]);
  });

  it("hear nothing more once sorted or opted out", async () => {
    const booked = await setup();
    await booked.say("tomorrow morning");
    await booked.say("yes");
    const stopped = await setup();
    await stopped.say("STOP");
    for (const c of [booked, stopped]) {
      c.clock.advance(5 * 60 * MIN);
      await c.engine.runDueWork();
    }
    expect((await booked.templates()).at(-1)).toBe("done_reattempt");
    expect((await stopped.templates()).at(-1)).toBe("opted_out");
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
