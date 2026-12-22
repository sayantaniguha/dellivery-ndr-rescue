import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "./client.js";
import { conversations, ndrs, tmsAccounts, tmsWrites } from "./schema.js";

let database: Database;
beforeAll(async () => {
  database = await openDatabase("pglite:memory");
}, 30_000);
afterAll(() => database?.close());

describe("database", () => {
  it("applies migrations and stores an NDR with its conversation", async () => {
    const { db } = database;
    const [account] = await db.insert(tmsAccounts).values({ fingerprint: "fp1", encryptedKey: "enc" }).returning();
    const [ndr] = await db
      .insert(ndrs)
      .values({
        tmsAccountId: account!.id,
        ndrId: "NDR1",
        awb: "DLV1",
        brand: "Plum",
        reasonCode: "ADDRESS_ISSUE",
        attemptNo: 1,
        attemptedAt: new Date("2026-12-21T10:00:00Z"),
        codAmount: "499",
        customerName: "A",
        customerPhone: "9000000000",
        address: { line1: "12 MG Road", city: "Pune", pincode: "411001" },
        items: [],
        source: "poll",
        raw: {},
      })
      .returning();
    await db.insert(conversations).values({ id: "conv_1", ndrRowId: ndr!.id, channel: "web", chatToken: "tok1" });

    const [row] = await db.select().from(conversations).where(eq(conversations.id, "conv_1"));
    expect(row?.state).toBe("OPENED");
    expect(row?.humanTakeover).toBe(false);
  });

  it("refuses to queue the same TMS write twice (unique Idempotency-Key per account)", async () => {
    const { db } = database;
    const [account] = await db.insert(tmsAccounts).values({ fingerprint: "fp2", encryptedKey: "enc" }).returning();
    const row = {
      tmsAccountId: account!.id,
      awb: "DLV1",
      action: "reattempt" as const,
      payload: { date: "2026-12-23", slot: "morning" },
      idempotencyKey: "ndr-rescue:NDR1:reattempt:abc",
    };
    await db.insert(tmsWrites).values(row);
    await expect(db.insert(tmsWrites).values(row)).rejects.toThrow();
    // ...but a different account (e.g. a grader's key) may use the same key.
    const [other] = await db.insert(tmsAccounts).values({ fingerprint: "fp3", encryptedKey: "enc" }).returning();
    await expect(db.insert(tmsWrites).values({ ...row, tmsAccountId: other!.id })).resolves.toBeDefined();
  });

  it("allows only one conversation per NDR", async () => {
    const { db } = database;
    const [first] = await db.select().from(conversations).where(eq(conversations.id, "conv_1"));
    await expect(
      db.insert(conversations).values({ id: "conv_2", ndrRowId: first!.ndrRowId, channel: "web", chatToken: "tok2" }),
    ).rejects.toThrow();
  });
});
