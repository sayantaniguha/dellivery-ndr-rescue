import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { ndrs, timelineEvents } from "../db/schema.js";
import type { NdrEvent } from "../tms/types.js";

export type NdrSource = "poll" | "webhook" | "eval" | "sandbox";
export type NdrRow = typeof ndrs.$inferSelect;

/**
 * Store an NDR once. The poller, the webhook and the eval hook can all deliver the same
 * NDR, in any order and at the same time; the unique (account, ndr_id) index makes the
 * second insert a no-op, so only the first one counts as new.
 */
export async function ingestNdr(
  db: Db,
  accountId: number,
  event: NdrEvent,
  source: NdrSource,
): Promise<{ row: NdrRow; isNew: boolean }> {
  const [inserted] = await db
    .insert(ndrs)
    .values({
      tmsAccountId: accountId,
      ndrId: event.ndr_id,
      awb: event.awb,
      brand: event.brand,
      reasonCode: event.reason_code,
      courierRemark: event.courier_remark ?? null,
      attemptNo: event.attempt_no,
      attemptedAt: new Date(event.attempted_at),
      codAmount: String(event.cod_amount),
      preferredLanguage: event.customer.preferred_language ?? null,
      customerName: event.customer.name,
      customerPhone: event.customer.phone,
      address: event.address,
      items: event.items,
      source,
      raw: event,
    })
    .onConflictDoNothing({ target: [ndrs.tmsAccountId, ndrs.ndrId] })
    .returning();

  if (inserted) {
    await db.insert(timelineEvents).values({
      tmsAccountId: accountId,
      awb: event.awb,
      type: "NDR_RECEIVED",
      data: { source, ndrId: event.ndr_id, reasonCode: event.reason_code, attemptNo: event.attempt_no },
    });
    return { row: inserted, isNew: true };
  }

  const [existing] = await db
    .select()
    .from(ndrs)
    .where(and(eq(ndrs.tmsAccountId, accountId), eq(ndrs.ndrId, event.ndr_id)));
  return { row: existing!, isNew: false };
}

/** Which of these NDR ids we already have, so the poller can tell old pages from new ones. */
export async function knownNdrIds(db: Db, accountId: number, ndrIds: string[]): Promise<Set<string>> {
  if (ndrIds.length === 0) return new Set();
  const rows = await db
    .select({ ndrId: ndrs.ndrId })
    .from(ndrs)
    .where(and(eq(ndrs.tmsAccountId, accountId), inArray(ndrs.ndrId, ndrIds)));
  return new Set(rows.map((r) => r.ndrId));
}

export async function hasAnyNdr(db: Db, accountId: number): Promise<boolean> {
  const [row] = await db.select({ id: ndrs.id }).from(ndrs).where(eq(ndrs.tmsAccountId, accountId)).limit(1);
  return row !== undefined;
}

export async function isKnownAwb(db: Db, accountId: number, awb: string): Promise<boolean> {
  const [row] = await db
    .select({ id: ndrs.id })
    .from(ndrs)
    .where(and(eq(ndrs.tmsAccountId, accountId), eq(ndrs.awb, awb)))
    .limit(1);
  return row !== undefined;
}
