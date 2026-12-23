import { sql } from "drizzle-orm";
import {
  bigserial,
  serial,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

const createdAt = (name = "created_at") => timestamp(name, { withTimezone: true }).notNull().defaultNow();
// $onUpdate is applied by Drizzle on every update query; without it updated_at would stay at the insert time.
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

/**
 * One row per TMS API key we act with: our own, plus each key the graders' tests send.
 * The key is stored encrypted (never logged); `fingerprint` is a hash used for lookups.
 */
export const tmsAccounts = pgTable("tms_accounts", {
  id: serial("id").primaryKey(),
  fingerprint: text("fingerprint").notNull().unique(),
  encryptedKey: text("encrypted_key").notNull(),
  label: text("label"),
  createdAt: createdAt(),
});

/** NDR events as received from the TMS (poll, webhook or eval hook). */
export const ndrs = pgTable(
  "ndrs",
  {
    // TMS ndr_id is unique per tenant, so the key includes the account.
    id: serial("id").primaryKey(),
    tmsAccountId: integer("tms_account_id").notNull().references(() => tmsAccounts.id),
    ndrId: text("ndr_id").notNull(),
    awb: text("awb").notNull(),
    brand: text("brand").notNull(),
    reasonCode: text("reason_code").notNull(),
    courierRemark: text("courier_remark"),
    attemptNo: integer("attempt_no").notNull(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
    codAmount: numeric("cod_amount", { precision: 10, scale: 2 }).notNull(),
    preferredLanguage: text("preferred_language"),
    // PII: stays in our database; masked before any LLM prompt or log line.
    customerName: text("customer_name").notNull(),
    customerPhone: text("customer_phone").notNull(),
    address: jsonb("address").$type<{ line1: string; landmark?: string | null; city: string; pincode: string }>().notNull(),
    items: jsonb("items").$type<{ sku: string; name: string; qty: number }[]>().notNull(),
    source: text("source").$type<"poll" | "webhook" | "eval" | "sandbox">().notNull(),
    raw: jsonb("raw").notNull(),
    receivedAt: createdAt("received_at"),
  },
  (t) => [
    uniqueIndex("ndrs_account_ndr_id").on(t.tmsAccountId, t.ndrId),
    index("ndrs_awb").on(t.awb),
  ],
);

export type ConversationState =
  | "OPENED"
  | "AWAITING_REPLY"
  | "COLLECTING"
  | "AWAITING_CONFIRMATION"
  | "WRITING"
  | "RESOLVED"
  | "OPTED_OUT"
  | "CLOSED_POLITELY"
  | "HANDED_TO_OPS";

export const conversations = pgTable(
  "conversations",
  {
    id: text("id").primaryKey(), // e.g. "conv_<random>"; also returned to the eval hooks
    ndrRowId: integer("ndr_row_id").notNull().references(() => ndrs.id),
    channel: text("channel").$type<"web" | "eval">().notNull(),
    // Unguessable token for the customer's chat link.
    chatToken: text("chat_token").notNull().unique(),
    state: text("state").$type<ConversationState>().notNull().default("OPENED"),
    language: text("language"), // en | hi | hinglish | ta
    /** What we're about to confirm with the customer (e.g. {action: "reattempt", date, slot}). */
    pendingOutcome: jsonb("pending_outcome"),
    /** What's been collected so far (day, slot, address parts) and the question the opening asked. */
    draft: jsonb("draft").notNull().default({}),
    /** The final outcome, once written (or decided without a write, e.g. close_politely). */
    outcome: jsonb("outcome"),
    humanTakeover: boolean("human_takeover").notNull().default(false),
    takenOverBy: text("taken_over_by"),
    clarifyCount: integer("clarify_count").notNull().default(0),
    reminderDueAt: timestamp("reminder_due_at", { withTimezone: true }),
    reminderSentAt: timestamp("reminder_sent_at", { withTimezone: true }),
    handoffDueAt: timestamp("handoff_due_at", { withTimezone: true }),
    lastCustomerMessageAt: timestamp("last_customer_message_at", { withTimezone: true }),
    openedAt: createdAt("opened_at"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("conversations_state").on(t.state),
    index("conversations_reminder_due").on(t.reminderDueAt),
    // At most one live conversation per NDR.
    uniqueIndex("conversations_one_per_ndr").on(t.ndrRowId),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    conversationId: text("conversation_id").notNull().references(() => conversations.id),
    author: text("author").$type<"customer" | "bot" | "ops" | "system">().notNull(),
    text: text("text").notNull(),
    meta: jsonb("meta"), // e.g. {intent, template, opsUser}
    createdAt: createdAt(),
  },
  (t) => [index("messages_conversation").on(t.conversationId, t.createdAt)],
);

/**
 * Outbox of TMS writes. A row is inserted BEFORE calling the TMS, keyed by its
 * Idempotency-Key, so a crash or an ambiguous failure can be retried with the same key and
 * the unique index stops us queuing the same action twice.
 */
export const tmsWrites = pgTable(
  "tms_writes",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    conversationId: text("conversation_id").references(() => conversations.id),
    tmsAccountId: integer("tms_account_id").notNull().references(() => tmsAccounts.id),
    awb: text("awb").notNull(),
    action: text("action").$type<"reattempt" | "address" | "payment-mode" | "rto" | "opt-out">().notNull(),
    payload: jsonb("payload").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").$type<"pending" | "confirmed" | "rejected" | "failed">().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    response: jsonb("response"),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    createdAt: createdAt(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("tms_writes_account_idem_key").on(t.tmsAccountId, t.idempotencyKey),
    index("tms_writes_pending").on(t.status, t.nextAttemptAt),
  ],
);

/** Append-only per-shipment timeline (M4): every event we see or cause. */
export const timelineEvents = pgTable(
  "timeline_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    tmsAccountId: integer("tms_account_id").notNull().references(() => tmsAccounts.id),
    awb: text("awb").notNull(),
    conversationId: text("conversation_id").references(() => conversations.id),
    type: text("type").notNull(), // NDR_RECEIVED, MESSAGE_SENT, OUTCOME_CONFIRMED, TMS_WRITE_CONFIRMED, ...
    data: jsonb("data"),
    at: createdAt("at"),
  },
  (t) => [index("timeline_awb").on(t.tmsAccountId, t.awb, t.at)],
);

/** Customers who said STOP. Checked before every outgoing message, reminders included. */
export const optOuts = pgTable(
  "opt_outs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    tmsAccountId: integer("tms_account_id").notNull().references(() => tmsAccounts.id),
    awb: text("awb").notNull(),
    phoneHash: text("phone_hash").notNull(),
    at: createdAt("at"),
  },
  (t) => [uniqueIndex("opt_outs_account_awb").on(t.tmsAccountId, t.awb), index("opt_outs_phone").on(t.phoneHash)],
);

/** Every LLM call, for the cost-per-rescued-shipment metric (G1) and debugging. No prompt text: it may hold PII. */
export const llmCalls = pgTable(
  "llm_calls",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    conversationId: text("conversation_id").references(() => conversations.id),
    model: text("model").notNull(),
    purpose: text("purpose").notNull(), // e.g. "extract"
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    costInr: numeric("cost_inr", { precision: 12, scale: 6 }).notNull().default(sql`0`),
    latencyMs: integer("latency_ms").notNull(),
    ok: boolean("ok").notNull(),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [index("llm_calls_conversation").on(t.conversationId)],
);
