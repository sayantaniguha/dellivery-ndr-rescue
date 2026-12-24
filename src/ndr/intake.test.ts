import { and, eq } from "drizzle-orm";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../db/client.js";
import { ndrs, timelineEvents } from "../db/schema.js";
import { ManualClock } from "../lib/manualClock.js";
import { accountKey, decryptKey, encryptKey, ensureAccount } from "../tms/accounts.js";
import { TmsClient } from "../tms/client.js";
import { FakeTms, fakeNdr } from "../tms/fakeTms.js";
import { idempotencyKey } from "../tms/idempotency.js";
import { SlidingWindowLimiter } from "../tms/rateLimiter.js";
import { ingestNdr, type NdrRow } from "./ingest.js";
import { NdrPoller } from "./poller.js";
import { awbFromWebhookBody, registerWebhookRoute, WebhookProcessor, webhookToken } from "./webhook.js";

const SECRET = "test-secret-at-least-32-characters-long";

let database: Database;
beforeAll(async () => {
  database = await openDatabase("pglite:memory");
}, 30_000);
afterAll(() => database?.close());

let accountSeq = 0;
/** A fresh fake TMS, client and account per test, so tests sharing the database don't collide. */
async function setup(events = 120) {
  const clock = new ManualClock();
  const tms = new FakeTms({ clock }).seed(Array.from({ length: events }, (_, i) => fakeNdr(i + 1)));
  const client = new TmsClient({
    baseUrl: "https://tms.test",
    apiKey: "test-key",
    limiter: new SlidingWindowLimiter(28, 60_000, clock),
    clock,
    fetch: tms.fetch,
    random: () => 0.5,
  });
  const accountId = await ensureAccount(database.db, `key-${++accountSeq}`, SECRET);
  const started: NdrRow[] = [];
  const poller = new NdrPoller({ db: database.db, client, accountId, clock, onNewNdr: (r) => void started.push(r) });
  return { clock, tms, client, accountId, poller, started, db: database.db };
}

const countRows = async (accountId: number) =>
  (await database.db.select({ id: ndrs.id }).from(ndrs).where(eq(ndrs.tmsAccountId, accountId))).length;

describe("accounts", () => {
  it("encrypts keys at rest and reads them back", async () => {
    const stored = encryptKey("tms-key-123", SECRET);
    expect(stored).not.toContain("tms-key-123");
    expect(decryptKey(stored, SECRET)).toBe("tms-key-123");
    expect(() => decryptKey(stored, "another-secret-of-at-least-32-chars!!")).toThrow();

    const id = await ensureAccount(database.db, "tms-key-123", SECRET);
    expect(await ensureAccount(database.db, "tms-key-123", SECRET)).toBe(id);
    expect(await accountKey(database.db, id, SECRET)).toBe("tms-key-123");
  });
});

describe("ingestNdr", () => {
  it("stores an NDR once, however many times it is delivered", async () => {
    const { db, accountId } = await setup(0);
    const event = fakeNdr(1);
    const results = await Promise.all([
      ingestNdr(db, accountId, event, "webhook"),
      ingestNdr(db, accountId, event, "poll"),
      ingestNdr(db, accountId, event, "poll"),
    ]);
    expect(results.filter((r) => r.isNew)).toHaveLength(1);
    expect(await countRows(accountId)).toBe(1);
    const timeline = await db
      .select()
      .from(timelineEvents)
      .where(and(eq(timelineEvents.tmsAccountId, accountId), eq(timelineEvents.type, "NDR_RECEIVED")));
    expect(timeline).toHaveLength(1);
  });
});

describe("NdrPoller", () => {
  it("does a full sweep first, then finds new NDRs with one or two requests", async () => {
    const { tms, poller, started, accountId } = await setup(120); // 3 pages of 50

    const first = await poller.pollOnce();
    expect(first).toMatchObject({ kind: "full", requests: 3, added: 120 });
    expect(started).toHaveLength(120);

    // Nothing new: one request.
    expect(await poller.pollOnce()).toMatchObject({ kind: "tail", requests: 1, added: 0 });

    // A new NDR is appended to the end of the feed.
    tms.seed([fakeNdr(500)]);
    const tail = await poller.pollOnce();
    expect(tail).toMatchObject({ kind: "tail", added: 1 });
    expect(tail.requests).toBeLessThanOrEqual(2);
    expect(started.at(-1)?.ndrId).toBe(fakeNdr(500).ndr_id);
    expect(await countRows(accountId)).toBe(121);
  });

  it("walks back over several pages when a burst of NDRs arrives", async () => {
    const { tms, poller, accountId } = await setup(120);
    await poller.pollOnce();
    tms.seed(Array.from({ length: 75 }, (_, i) => fakeNdr(1000 + i)));
    const tail = await poller.pollOnce();
    expect(tail.added).toBe(75);
    expect(await countRows(accountId)).toBe(195);
  });

  it("still finds new NDRs after closed ones shift the pages", async () => {
    const { tms, client, poller, accountId } = await setup(120);
    await poller.pollOnce(); // remembers page 3 as the last page
    // Close 60 NDRs (RTO), so the open feed shrinks to 2 pages, then add one.
    for (let i = 1; i <= 60; i++) {
      const awb = fakeNdr(i).awb;
      await client.write("rto", awb, { reason: "test" }, idempotencyKey(fakeNdr(i).ndr_id, "rto", {}));
    }
    tms.seed([fakeNdr(900)]);
    const tail = await poller.pollOnce();
    expect(tail.added).toBe(1);
    expect(await countRows(accountId)).toBe(121);
  });

  it("runs a full sweep again every 30 minutes", async () => {
    const { clock, poller } = await setup(10);
    await poller.pollOnce();
    clock.advance(29 * 60_000);
    expect((await poller.pollOnce()).kind).toBe("tail");
    clock.advance(60_000);
    expect((await poller.pollOnce()).kind).toBe("full");
  });

  it("opens nothing for the backlog on a new account, then opens each new NDR", async () => {
    const { tms, client, accountId, clock, db } = await setup(120);
    const started: NdrRow[] = [];
    const poller = new NdrPoller({ db, client, accountId, clock, skipBacklog: true, onNewNdr: (r) => void started.push(r) });

    expect(await poller.pollOnce()).toMatchObject({ kind: "full", added: 120 });
    expect(started).toHaveLength(0);

    tms.seed([fakeNdr(500)]);
    await poller.pollOnce();
    expect(started.map((r) => r.ndrId)).toEqual([fakeNdr(500).ndr_id]);
  });

  it("after a restart, opens the NDRs that arrived while it was down", async () => {
    const { tms, client, accountId, clock, db, poller: before } = await setup(20);
    await before.pollOnce();

    tms.seed([fakeNdr(600), fakeNdr(601)]);
    const started: NdrRow[] = [];
    const after = new NdrPoller({ db, client, accountId, clock, skipBacklog: true, onNewNdr: (r) => void started.push(r) });
    expect(await after.pollOnce()).toMatchObject({ kind: "full", added: 2 });
    expect(started).toHaveLength(2);
  });
});

describe("TMS webhook", () => {
  async function webhookSetup() {
    const s = await setup(5);
    const token = webhookToken(SECRET);
    const started: NdrRow[] = [];
    const processor = new WebhookProcessor({
      db: s.db,
      client: s.client,
      accountId: s.accountId,
      token,
      onNewNdr: (r) => void started.push(r),
    });
    const app = Fastify({ logger: false });
    registerWebhookRoute(app, processor, token);
    const post = (body: unknown, t = token) => app.inject({ method: "POST", url: `/webhooks/tms/${t}`, payload: body as object });
    return { ...s, processor, post, started };
  }

  it("rejects a wrong token and a body without an AWB", async () => {
    const { post, tms } = await webhookSetup();
    expect((await post({ awb: fakeNdr(1).awb }, "x".repeat(32))).statusCode).toBe(404);
    expect((await post({ hello: "world" })).statusCode).toBe(400);
    expect(tms.requests).toHaveLength(0);
  });

  it("reads the NDR back from the TMS and stores it once", async () => {
    const { post, processor, accountId, started, tms } = await webhookSetup();
    const awb = fakeNdr(2).awb;
    const replies = await Promise.all([post({ event: "ndr.created", data: { awb } }), post({ awb })]);
    expect(replies.map((r) => r.statusCode)).toEqual([202, 202]);
    await processor.idle();

    const rows = await database.db.select().from(ndrs).where(and(eq(ndrs.tmsAccountId, accountId), eq(ndrs.awb, awb)));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source).toBe("webhook");
    expect(started).toHaveLength(1);
    expect(tms.requests.filter((r) => r.path.includes(awb))).toHaveLength(1); // two posts, one lookup
  });

  it("ignores an AWB the TMS doesn't know (a forged webhook)", async () => {
    const { post, processor, accountId } = await webhookSetup();
    await post({ awb: "DLVFAKE0001" });
    await processor.idle();
    expect(await countRows(accountId)).toBe(0);
  });

  it("skips the TMS lookup when the poller already has the NDR", async () => {
    const { post, processor, poller, tms, started } = await webhookSetup();
    await poller.pollOnce();
    const before = tms.requests.length;
    await post({ awb: fakeNdr(3).awb });
    await processor.idle();
    expect(tms.requests.length).toBe(before);
    expect(started).toHaveLength(0);
  });

  it("finds the AWB in the envelopes the TMS might use", () => {
    expect(awbFromWebhookBody({ awb: "DLV1234" })).toBe("DLV1234");
    expect(awbFromWebhookBody({ event: "ndr.created", data: { awb: "DLV1234" } })).toBe("DLV1234");
    expect(awbFromWebhookBody({ ndr: { awb: "DLV1234" } })).toBe("DLV1234");
    expect(awbFromWebhookBody({ awb: "../../etc" })).toBeUndefined();
    expect(awbFromWebhookBody("DLV1234")).toBeUndefined();
  });
});
