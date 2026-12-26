import { and, asc, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type ConversationState, conversations, llmCalls, messages, ndrs, timelineEvents, tmsWrites } from "../db/schema.js";

/** What the ops console reads. Phone numbers are shown masked: the console login is shared for the demo. */

export const STATUS_GROUPS = {
  active: ["OPENED", "AWAITING_REPLY", "COLLECTING", "AWAITING_CONFIRMATION", "WRITING"],
  desk: ["HANDED_TO_OPS"],
  resolved: ["RESOLVED"],
  closed: ["CLOSED_POLITELY", "OPTED_OUT"],
} satisfies Record<string, ConversationState[]>;
export type StatusGroup = keyof typeof STATUS_GROUPS;

/** Outcomes that keep the order with the customer. A return (rto) is resolved but not rescued. */
const RESCUE_ACTIONS = ["reattempt", "address", "payment-mode"];

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return digits.length < 4 ? "••••" : `••••••${digits.slice(-4)}`;
}

export interface ListFilters {
  status?: StatusGroup;
  brand?: string;
  reason?: string;
  q?: string;
}

export async function listConversations(db: Db, f: ListFilters, limit = 200) {
  const where: SQL[] = [];
  if (f.status === "desk") {
    where.push(or(inArray(conversations.state, STATUS_GROUPS.desk), eq(conversations.humanTakeover, true))!);
  } else if (f.status) {
    where.push(inArray(conversations.state, STATUS_GROUPS[f.status]));
  }
  if (f.brand) where.push(eq(ndrs.brand, f.brand));
  if (f.reason) where.push(eq(ndrs.reasonCode, f.reason));
  if (f.q) {
    const like = `%${f.q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    where.push(or(ilike(ndrs.awb, like), ilike(ndrs.customerName, like))!);
  }

  const rows = await db
    .select({
      id: conversations.id,
      state: conversations.state,
      language: conversations.language,
      channel: conversations.channel,
      humanTakeover: conversations.humanTakeover,
      takenOverBy: conversations.takenOverBy,
      openedAt: conversations.openedAt,
      updatedAt: conversations.updatedAt,
      awb: ndrs.awb,
      brand: ndrs.brand,
      reasonCode: ndrs.reasonCode,
      customerName: ndrs.customerName,
      city: sql<string>`${ndrs.address}->>'city'`,
    })
    .from(conversations)
    .innerJoin(ndrs, eq(ndrs.id, conversations.ndrRowId))
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(conversations.updatedAt))
    .limit(limit);

  const last = rows.length
    ? await db
        .selectDistinctOn([messages.conversationId], { conversationId: messages.conversationId, author: messages.author, text: messages.text, at: messages.createdAt })
        .from(messages)
        .where(inArray(messages.conversationId, rows.map((r) => r.id)))
        .orderBy(messages.conversationId, desc(messages.id))
    : [];
  const lastBy = new Map(last.map((m) => [m.conversationId, m]));
  return rows.map((r) => ({ ...r, lastMessage: lastBy.get(r.id) ?? null }));
}

export async function conversationDetail(db: Db, id: string) {
  const [row] = await db
    .select({ conv: conversations, ndr: ndrs })
    .from(conversations)
    .innerJoin(ndrs, eq(ndrs.id, conversations.ndrRowId))
    .where(eq(conversations.id, id));
  if (!row) return undefined;
  const { conv, ndr } = row;

  const [thread, timeline, writes] = await Promise.all([
    db.select().from(messages).where(eq(messages.conversationId, id)).orderBy(asc(messages.id)),
    db
      .select({ type: timelineEvents.type, data: timelineEvents.data, at: timelineEvents.at })
      .from(timelineEvents)
      .where(and(eq(timelineEvents.tmsAccountId, ndr.tmsAccountId), eq(timelineEvents.awb, ndr.awb)))
      .orderBy(asc(timelineEvents.id)),
    db
      .select({ action: tmsWrites.action, payload: tmsWrites.payload, status: tmsWrites.status, attempts: tmsWrites.attempts, createdAt: tmsWrites.createdAt })
      .from(tmsWrites)
      .where(eq(tmsWrites.conversationId, id))
      .orderBy(asc(tmsWrites.id)),
  ]);

  return {
    id: conv.id,
    state: conv.state,
    language: conv.language,
    channel: conv.channel,
    humanTakeover: conv.humanTakeover,
    takenOverBy: conv.takenOverBy,
    outcome: conv.outcome,
    pendingOutcome: conv.pendingOutcome,
    openedAt: conv.openedAt,
    resolvedAt: conv.resolvedAt,
    ndr: {
      awb: ndr.awb,
      brand: ndr.brand,
      reasonCode: ndr.reasonCode,
      courierRemark: ndr.courierRemark,
      attemptNo: ndr.attemptNo,
      codAmount: Number(ndr.codAmount),
      customerName: ndr.customerName,
      phone: maskPhone(ndr.customerPhone),
      city: ndr.address.city,
      pincode: ndr.address.pincode,
      items: ndr.items,
    },
    messages: thread.map((m) => ({ id: m.id, author: m.author, text: m.text, at: m.createdAt, by: (m.meta as { opsUser?: string } | null)?.opsUser })),
    timeline,
    writes,
  };
}

export async function metrics(db: Db) {
  const rows = await db
    .select({
      state: conversations.state,
      action: sql<string | null>`${conversations.outcome}->>'action'`,
      humanTakeover: conversations.humanTakeover,
      replied: sql<boolean>`${conversations.lastCustomerMessageAt} is not null`,
      openedAt: conversations.openedAt,
      resolvedAt: conversations.resolvedAt,
      brand: ndrs.brand,
      reasonCode: ndrs.reasonCode,
    })
    .from(conversations)
    .innerJoin(ndrs, eq(ndrs.id, conversations.ndrRowId));

  const contacted = rows.length;
  const resolvedRows = rows.filter((r) => r.state === "RESOLVED");
  const rescued = resolvedRows.filter((r) => r.action && RESCUE_ACTIONS.includes(r.action)).length;
  const durations = resolvedRows
    .filter((r) => r.resolvedAt)
    .map((r) => new Date(r.resolvedAt!).getTime() - new Date(r.openedAt).getTime())
    .sort((a, b) => a - b);
  const medianMs = durations.length ? durations[Math.floor((durations.length - 1) / 2)]! : null;

  const [cost] = await db.select({ inr: sql<string>`coalesce(sum(${llmCalls.costInr}), 0)`, calls: sql<number>`count(*)` }).from(llmCalls);
  const llmInr = Number(cost?.inr ?? 0);

  return {
    contacted,
    replied: rows.filter((r) => r.replied).length,
    resolved: resolvedRows.length,
    rescued,
    rescuedPct: contacted ? Math.round((rescued / contacted) * 1000) / 10 : 0,
    returns: resolvedRows.filter((r) => r.action === "rto").length,
    needsDesk: rows.filter((r) => r.state === "HANDED_TO_OPS" || r.humanTakeover).length,
    optedOut: rows.filter((r) => r.state === "OPTED_OUT").length,
    medianMinutesToResolve: medianMs === null ? null : Math.round(medianMs / 6_000) / 10,
    llm: { calls: Number(cost?.calls ?? 0), inr: llmInr },
    brands: [...new Set(rows.map((r) => r.brand))].sort(),
    reasons: [...new Set(rows.map((r) => r.reasonCode))].sort(),
  };
}
