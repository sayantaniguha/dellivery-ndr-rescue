import { createHash, randomBytes } from "node:crypto";
import { and, asc, eq, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type ConversationState, conversations, llmCalls, messages, ndrs, optOuts, timelineEvents, tmsWrites } from "../db/schema.js";
import { istDate, nextSendableTime } from "../lib/time.js";
import type { TmsClient } from "../tms/client.js";
import { isAmbiguousWriteFailure, TmsHttpError } from "../tms/errors.js";
import { idempotencyKey } from "../tms/idempotency.js";
import { type Clock, systemClock } from "../tms/rateLimiter.js";
import type { WriteResult } from "../tms/types.js";
import { afterWrite, type ConversationSnapshot, decide, type Draft, windowLabels, type WriteRequest, type WriteResultForFlow } from "./flow.js";
import type { LlmExtractor } from "./nlu/gemini.js";
import type { Language } from "./nlu/types.js";
import { understand } from "./nlu/understand.js";
import { llmCostInr } from "../costs.js";
import { BrandBook, fitLanguage } from "./brands.js";
import { render, type Reply } from "./templates.js";
import type { NdrRow } from "../ndr/ingest.js";

type ConversationRow = typeof conversations.$inferSelect;

export interface EngineDeps {
  db: Db;
  clientFor: (accountId: number) => Promise<TmsClient>;
  llm?: LlmExtractor;
  clock?: Clock;
  logger?: { warn(obj: object, msg: string): void; info(obj: object, msg: string): void };
  /** Per-brand rules. Defaults to everything allowed for every brand. */
  brands?: BrandBook;
}

/** Ritu: "One reminder. Then it comes to my team. We don't spam." */
export const REMINDER_AFTER_MS = 30 * 60_000;
export const HANDOFF_AFTER_MS = 2 * 60 * 60_000;
/** States where the bot has asked something and is waiting on the customer. */
const WAITING: ConversationState[] = ["AWAITING_REPLY", "COLLECTING", "AWAITING_CONFIRMATION"];

/** Rounds of a write before it goes to the desk: the first try, then retries 1, 2, 4 and 8 minutes apart. */
export const MAX_WRITE_ROUNDS = 5;
const CLAIM_MS = 5 * 60_000;
const retryDelayMs = (round: number) => Math.min(2 ** (round - 1), 15) * 60_000;

/** Opening language: the NDR's preference, else a guess from the city. Switches after the first reply. */
export function openingLanguage(ndr: Pick<NdrRow, "preferredLanguage">, city: string): Language {
  const pref = ndr.preferredLanguage;
  if (pref === "en" || pref === "hi" || pref === "ta" || pref === "hinglish") return pref;
  if (/chennai|coimbatore|madurai/i.test(city)) return "ta";
  if (/delhi|lucknow|patna|jaipur|kanpur|noida|gurugram/i.test(city)) return "hinglish";
  return "en";
}

export class ConversationEngine {
  private readonly clock: Clock;
  private readonly brands: BrandBook;
  private readonly locks = new Map<string, Promise<unknown>>();
  private jobTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: EngineDeps) {
    this.clock = deps.clock ?? systemClock;
    this.brands = deps.brands ?? new BrandBook();
  }

  /**
   * Open the conversation for an NDR, or return the one already open. Sends the opening message.
   * `language` overrides the opening language (the Try page lets visitors pick one).
   */
  async start(
    ndr: NdrRow,
    channel: "web" | "eval",
    opts: { language?: Language } = {},
  ): Promise<{ conversationId: string; chatToken: string; messages: string[]; created: boolean }> {
    const { db } = this.deps;
    const existing = await this.conversationFor(ndr.id);
    if (existing) return { conversationId: existing.id, chatToken: existing.chatToken, messages: await this.botMessages(existing.id), created: false };

    const city = ndr.address.city;
    const rules = this.brands.rules(ndr.brand);
    const lang = fitLanguage(rules, opts.language ?? openingLanguage(ndr, city));
    const today = istDate(this.clock.now());
    const opening: Reply = {
      key: "opening",
      reason: ndr.reasonCode,
      brand: ndr.brand,
      amount: Number(ndr.codAmount),
      name: ndr.customerName,
      tone: rules.tone,
      offerPrepaid: rules.actions.includes("payment-mode"),
      ...windowLabels(today, lang),
    };
    const id = `conv_${randomBytes(9).toString("base64url")}`;
    const [created] = await db
      .insert(conversations)
      .values({
        id,
        ndrRowId: ndr.id,
        channel,
        chatToken: randomBytes(18).toString("base64url"),
        state: "AWAITING_REPLY",
        language: lang,
        draft: { draft: {}, asked: ndr.reasonCode === "CUSTOMER_REFUSED" ? "want_it" : undefined },
        reminderDueAt: new Date(nextSendableTime(this.clock.now() + REMINDER_AFTER_MS)),
      })
      .onConflictDoNothing({ target: conversations.ndrRowId })
      .returning();
    if (!created) {
      // Opened at the same moment by the poller and an eval call: use theirs.
      const theirs = (await this.conversationFor(ndr.id))!;
      return { conversationId: theirs.id, chatToken: theirs.chatToken, messages: await this.botMessages(theirs.id), created: false };
    }

    const text = render(opening, lang);
    await db.insert(messages).values({ conversationId: id, author: "bot", text, meta: { template: "opening" } });
    await this.timeline(ndr, id, "CONVERSATION_OPENED", { channel, language: lang });
    return { conversationId: id, chatToken: created.chatToken, messages: [text], created: true };
  }

  /** The brand's rules, for the console. */
  brandRules(brand: string) {
    return this.brands.rules(brand);
  }

  /** Someone from the desk takes the chat. The bot stops replying and sends no reminders. */
  takeOver(conversationId: string, user: string): Promise<void> {
    return this.withLock(conversationId, async () => {
      const { conv, ndr } = await this.mustLoad(conversationId);
      if (conv.humanTakeover) return;
      await this.deps.db
        .update(conversations)
        .set({ humanTakeover: true, takenOverBy: user, reminderDueAt: null, handoffDueAt: null })
        .where(eq(conversations.id, conversationId));
      await this.deps.db.insert(messages).values({ conversationId, author: "system", text: `${user} took over the chat`, meta: { opsUser: user } });
      await this.timeline(ndr, conversationId, "TAKEN_OVER", { by: user });
    });
  }

  /** The desk gives the chat back. A chat the bot had handed over starts waiting for the customer again. */
  handBack(conversationId: string, user: string): Promise<void> {
    return this.withLock(conversationId, async () => {
      const { conv, ndr } = await this.mustLoad(conversationId);
      if (!conv.humanTakeover) return;
      const state = conv.state === "HANDED_TO_OPS" ? "AWAITING_REPLY" : conv.state;
      await this.deps.db.update(conversations).set({ humanTakeover: false, takenOverBy: null, state }).where(eq(conversations.id, conversationId));
      await this.deps.db.insert(messages).values({ conversationId, author: "system", text: `${user} handed the chat back to the bot`, meta: { opsUser: user } });
      await this.timeline(ndr, conversationId, "HANDED_BACK", { by: user });
      if (WAITING.includes(state)) await this.waitForReply(conv);
    });
  }

  /** A message typed by the desk. Taking over comes first, so the bot can't talk over them. */
  async opsReply(conversationId: string, user: string, text: string): Promise<void> {
    const { conv } = await this.mustLoad(conversationId);
    if (conv.state === "OPTED_OUT") throw new OpsActionRefused("This customer said STOP. No more messages can be sent.");
    await this.takeOver(conversationId, user);
    await this.withLock(conversationId, async () => {
      const { ndr } = await this.mustLoad(conversationId);
      await this.deps.db.insert(messages).values({ conversationId, author: "ops", text, meta: { opsUser: user } });
      await this.timeline(ndr, conversationId, "OPS_MESSAGE_SENT", { by: user });
    });
  }

  /**
   * Handle one customer message and return the bot's replies. Messages in the same conversation
   * are handled one at a time, and the reply comes only after any TMS write has finished.
   */
  handleMessage(conversationId: string, text: string): Promise<string[]> {
    return this.withLock(conversationId, () => this.process(conversationId, text));
  }

  /** One thing at a time per conversation: customer messages and background retries alike. */
  private withLock<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(conversationId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    this.locks.set(conversationId, run);
    run
      .finally(() => {
        if (this.locks.get(conversationId) === run) this.locks.delete(conversationId);
      })
      .catch(() => {}); // the caller gets the error from `run`
    return run;
  }

  /** Run the background work that's due. Called every few seconds by startJobs(). */
  async runDueWork(): Promise<{ retried: number; reminded: number; handedOff: number }> {
    return { retried: await this.retryDueWrites(), reminded: await this.sendDueReminders(), handedOff: await this.handOffSilent() };
  }

  /** One reminder to a customer who hasn't answered the bot's question. */
  async sendDueReminders(limit = 50): Promise<number> {
    return this.forEachDue(conversations.reminderDueAt, limit, async (conv, ndr) => {
      if (conv.reminderSentAt) return false;
      const lang = (conv.language as Language | null) ?? "en";
      const { tone } = this.brands.rules(ndr.brand);
      await this.sendBot(conv.id, [{ key: "reminder", brand: ndr.brand, name: ndr.customerName, tone }], lang);
      await this.deps.db
        .update(conversations)
        .set({ reminderSentAt: new Date(this.clock.now()), handoffDueAt: new Date(nextSendableTime(this.clock.now() + HANDOFF_AFTER_MS)) })
        .where(eq(conversations.id, conv.id));
      await this.timeline(ndr, conv.id, "REMINDER_SENT", {});
      return true;
    });
  }

  /** Still silent after the reminder: the desk takes it from here. */
  async handOffSilent(limit = 50): Promise<number> {
    return this.forEachDue(conversations.handoffDueAt, limit, async (conv, ndr) => {
      const lang = (conv.language as Language | null) ?? "en";
      await this.deps.db.update(conversations).set({ state: "HANDED_TO_OPS" }).where(eq(conversations.id, conv.id));
      await this.timeline(ndr, conv.id, "HANDED_TO_OPS", { reason: "no_reply" });
      await this.sendBot(conv.id, [{ key: "handoff" }], lang);
      return true;
    });
  }

  /**
   * Conversations whose `due` time has passed. Each is claimed by clearing the time (so two
   * ticks or two instances can't both act), then checked again under the conversation's lock:
   * a reply, a STOP or a takeover since then cancels it.
   */
  private async forEachDue(
    due: typeof conversations.reminderDueAt | typeof conversations.handoffDueAt,
    limit: number,
    act: (conv: ConversationRow, ndr: NdrRow) => Promise<boolean>,
  ): Promise<number> {
    const { db } = this.deps;
    const now = new Date(this.clock.now());
    const rows = await db.select({ id: conversations.id }).from(conversations).where(lte(due, now)).orderBy(asc(due)).limit(limit);
    let done = 0;
    for (const { id } of rows) {
      const column = due === conversations.reminderDueAt ? { reminderDueAt: null } : { handoffDueAt: null };
      const [claimed] = await db.update(conversations).set(column).where(and(eq(conversations.id, id), lte(due, now))).returning({ id: conversations.id });
      if (!claimed) continue;
      const acted = await this.withLock(id, async () => {
        const loaded = await this.load(id);
        if (!loaded || loaded.conv.humanTakeover || !WAITING.includes(loaded.conv.state)) return false;
        return act(loaded.conv, loaded.ndr);
      }).catch((err: Error) => {
        this.deps.logger?.warn({ conversationId: id, err: err.message }, "scheduled message failed");
        return false;
      });
      if (acted) done++;
    }
    return done;
  }

  startJobs(everyMs = 15_000): void {
    if (this.jobTimer) return;
    let running = false;
    this.jobTimer = setInterval(() => {
      if (running) return;
      running = true;
      this.runDueWork()
        .catch((err: Error) => this.deps.logger?.warn({ err: err.message }, "background work failed"))
        .finally(() => (running = false));
    }, everyMs);
    this.jobTimer.unref();
  }

  stopJobs(): void {
    clearInterval(this.jobTimer);
    this.jobTimer = undefined;
  }

  /**
   * Re-send writes the TMS didn't answer, with the same Idempotency-Key. When one lands, the
   * customer who was told "I'm updating this now" gets the confirmation. After MAX_WRITE_ROUNDS
   * the write is marked failed and the conversation goes to the desk.
   */
  async retryDueWrites(limit = 20): Promise<number> {
    const { db } = this.deps;
    const now = new Date(this.clock.now());
    const due = await db
      .select({ id: tmsWrites.id, conversationId: tmsWrites.conversationId })
      .from(tmsWrites)
      .where(and(eq(tmsWrites.status, "pending"), lte(tmsWrites.nextAttemptAt, now)))
      .orderBy(asc(tmsWrites.nextAttemptAt))
      .limit(limit);
    let retried = 0;
    for (const { id, conversationId } of due) {
      // Claim it, so a second instance (or an overlapping tick) doesn't send it at the same time.
      const [claimed] = await db
        .update(tmsWrites)
        .set({ nextAttemptAt: new Date(this.clock.now() + CLAIM_MS) })
        .where(and(eq(tmsWrites.id, id), eq(tmsWrites.status, "pending"), lte(tmsWrites.nextAttemptAt, now)))
        .returning({ id: tmsWrites.id });
      if (!claimed) continue;
      retried++;
      const retry = () => this.retryWrite(id);
      await (conversationId ? this.withLock(conversationId, retry) : retry()).catch((err: Error) =>
        this.deps.logger?.warn({ writeId: id, err: err.message }, "write retry failed"),
      );
    }
    return retried;
  }

  private async retryWrite(writeId: number): Promise<void> {
    const { db } = this.deps;
    const [row] = await db.select().from(tmsWrites).where(eq(tmsWrites.id, writeId));
    if (!row || row.status !== "pending") return;
    const [ndr] = await db.select().from(ndrs).where(and(eq(ndrs.tmsAccountId, row.tmsAccountId), eq(ndrs.awb, row.awb)));
    if (!ndr) return;
    const write = { action: row.action, payload: row.payload } as WriteRequest;
    const result = await this.attemptWrite(row, ndr, write);

    if (!result.ok && result.kind === "pending" && row.attempts + 1 >= MAX_WRITE_ROUNDS) {
      await db.update(tmsWrites).set({ status: "failed", nextAttemptAt: null }).where(eq(tmsWrites.id, row.id));
      await this.timeline(ndr, row.conversationId ?? undefined, "TMS_WRITE_FAILED", { action: row.action, attempts: row.attempts + 1 });
      this.deps.logger?.warn({ awb: ndr.awb, action: row.action }, "tms write gave up, handed to the desk");
    }

    // Only a conversation still waiting on this very write hears about it. After a STOP the
    // write is still finished (the customer asked for it), but nothing more is sent.
    const loaded = row.conversationId ? await this.load(row.conversationId) : undefined;
    if (!loaded || loaded.conv.state !== "WRITING") return;
    const { conv } = loaded;
    const snapshot = toSnapshot(conv, ndr);
    const waitingOn = snapshot.pending && idempotencyKey(ndr.ndrId, snapshot.pending.action, snapshot.pending.payload);
    if (waitingOn !== row.idempotencyKey) return;

    const lang = (conv.language as Language | null) ?? "en";
    const env = { today: istDate(this.clock.now()) };
    let after: { replies: Reply[]; next: ConversationSnapshot };
    if (!result.ok && result.kind === "pending") {
      if (row.attempts + 1 < MAX_WRITE_ROUNDS) return; // still trying; they've already been told
      after = { replies: [{ key: "handoff" }], next: { ...snapshot, state: "HANDED_TO_OPS" } };
    } else {
      after = afterWrite(snapshot, write, result, env, lang);
    }
    await this.save(conv, ndr, after.next, lang, write);
    // The desk has the chat: the outcome is recorded (they see it in the timeline), but the bot stays quiet.
    if (conv.humanTakeover) return;
    if (WAITING.includes(after.next.state)) await this.waitForReply(conv); // e.g. the TMS refused the day: we've asked again
    await this.sendBot(conv.id, after.replies, lang);
  }

  private async process(conversationId: string, text: string): Promise<string[]> {
    const { db } = this.deps;
    const loaded = await this.load(conversationId);
    if (!loaded) throw new ConversationNotFound(conversationId);
    const { conv, ndr } = loaded;
    const now = new Date(this.clock.now());

    await db.insert(messages).values({ conversationId, author: "customer", text });
    await db.update(conversations).set({ lastCustomerMessageAt: now, reminderDueAt: null, handoffDueAt: null }).where(eq(conversations.id, conversationId));

    if (conv.humanTakeover) return []; // a person from the desk is replying

    const today = istDate(this.clock.now());
    const snapshot = toSnapshot(conv, ndr);
    const u = await understand(
      text,
      {
        today,
        city: ndr.address.city,
        reasonCode: ndr.reasonCode,
        lastQuestion: snapshot.pending ? `Confirm: ${snapshot.pending.action}` : undefined,
        pii: { name: ndr.customerName, phone: ndr.customerPhone, address: ndr.address },
        onLlmCall: (c) =>
          db
            .insert(llmCalls)
            .values({
              conversationId,
              model: c.model,
              purpose: "extract",
              inputTokens: c.inputTokens,
              outputTokens: c.outputTokens,
              costInr: llmCostInr(c.model, c.inputTokens, c.outputTokens).toFixed(6),
              latencyMs: c.latencyMs,
              ok: c.ok,
              error: c.error,
            })
            .then(() => {}),
      },
      this.deps.llm,
    );
    const rules = this.brands.rules(ndr.brand);
    const lang = fitLanguage(rules, u.language ?? (conv.language as Language) ?? "en");
    await this.timeline(ndr, conversationId, "CUSTOMER_REPLIED", { intent: u.intent, source: u.source });

    // Check a 6-digit pincode with the TMS before anything else (Karan: "use it before writing").
    let pincodeCheck;
    const pin = u.address?.pincode;
    if (pin && /^\d{6}$/.test(pin)) {
      pincodeCheck = await (await this.deps.clientFor(ndr.tmsAccountId)).checkPincode(pin).catch(() => undefined);
    }

    const env = { today, pincodeCheck, rules };
    const decision = decide(snapshot, u, env, lang);
    let replies = decision.replies;
    let next = decision.next;

    if (decision.write) {
      if (decision.write.action !== "opt-out") await this.timeline(ndr, conversationId, "CUSTOMER_CONFIRMED", { action: decision.write.action });
      const result = await this.performWrite(conv, ndr, decision.write);
      const after = afterWrite(next, decision.write, result, env, lang);
      replies = [...replies, ...after.replies];
      next = after.next;
      if (decision.write.action === "opt-out") await this.recordOptOut(ndr);
    }

    await this.save(conv, ndr, next, lang, decision.write);
    if (WAITING.includes(next.state)) await this.waitForReply(conv);
    return this.sendBot(conversationId, replies, lang);
  }

  /** The bot has asked something. The one reminder comes first; once it's been used, the next silence goes to the desk. */
  private async waitForReply(conv: ConversationRow): Promise<void> {
    const at = (ms: number) => new Date(nextSendableTime(this.clock.now() + ms));
    await this.deps.db
      .update(conversations)
      .set(conv.reminderSentAt ? { handoffDueAt: at(HANDOFF_AFTER_MS) } : { reminderDueAt: at(REMINDER_AFTER_MS) })
      .where(eq(conversations.id, conv.id));
  }

  private async sendBot(conversationId: string, replies: Reply[], lang: Language): Promise<string[]> {
    const texts = replies.map((r) => render(r, lang));
    for (const [i, t] of texts.entries()) {
      await this.deps.db.insert(messages).values({ conversationId, author: "bot", text: t, meta: { template: replies[i]!.key } });
    }
    return texts;
  }

  /**
   * Write through the outbox. The row is stored before the call, keyed by an Idempotency-Key
   * built from the action itself, so every retry (now or after a restart) sends the same key
   * and the TMS can't book twice. A lost response after a successful write is retried with
   * that key and comes back as a replay.
   */
  private async performWrite(conv: ConversationRow, ndr: NdrRow, write: WriteRequest): Promise<WriteResultForFlow> {
    const { db } = this.deps;
    const key = idempotencyKey(ndr.ndrId, write.action, write.payload);
    await db
      .insert(tmsWrites)
      .values({ conversationId: conv.id, tmsAccountId: ndr.tmsAccountId, awb: ndr.awb, action: write.action, payload: write.payload, idempotencyKey: key })
      .onConflictDoNothing({ target: [tmsWrites.tmsAccountId, tmsWrites.idempotencyKey] });
    const [row] = await db
      .select()
      .from(tmsWrites)
      .where(and(eq(tmsWrites.tmsAccountId, ndr.tmsAccountId), eq(tmsWrites.idempotencyKey, key)));
    if (row!.status === "confirmed") {
      return { ok: true, paymentLink: (row!.response as WriteResult | null)?.payment_link };
    }
    return this.attemptWrite(row!, ndr, write);
  }

  /** One round: send the write (the client retries a few times inside) and record what happened. */
  private async attemptWrite(row: typeof tmsWrites.$inferSelect, ndr: NdrRow, write: WriteRequest): Promise<WriteResultForFlow> {
    const { db } = this.deps;
    const conversationId = row.conversationId ?? undefined;
    const round = row.attempts + 1;
    await this.timeline(ndr, conversationId, "TMS_WRITE_SENT", { action: write.action, round });
    try {
      const client = await this.deps.clientFor(ndr.tmsAccountId);
      const res = await client.write(write.action, ndr.awb, write.payload as never, row.idempotencyKey);
      await db
        .update(tmsWrites)
        .set({ status: "confirmed", attempts: round, response: res.data, confirmedAt: new Date(this.clock.now()), lastError: null, nextAttemptAt: null })
        .where(eq(tmsWrites.id, row.id));
      await this.timeline(ndr, conversationId, "TMS_WRITE_CONFIRMED", { action: write.action, attempts: res.attempts, replayed: res.replayed });
      if (res.replayed) {
        // The TMS had already applied this write (an earlier response was lost); the same key stopped a second booking.
        await this.timeline(ndr, conversationId, "DUPLICATE_PREVENTED", { action: write.action });
      }
      return { ok: true, paymentLink: res.data.payment_link };
    } catch (err) {
      const message = (err as Error).message;
      if (err instanceof TmsHttpError && !isAmbiguousWriteFailure(err)) {
        await db.update(tmsWrites).set({ status: "rejected", attempts: round, lastError: `${err.status} ${err.code}`, nextAttemptAt: null }).where(eq(tmsWrites.id, row.id));
        await this.timeline(ndr, conversationId, "TMS_WRITE_REJECTED", { action: write.action, code: err.code });
        return { ok: false, kind: "rejected", code: err.code };
      }
      // Ambiguous: it may or may not have been applied. Keep it pending; a retry with the same key is safe.
      await db
        .update(tmsWrites)
        .set({ status: "pending", attempts: round, lastError: message.slice(0, 200), nextAttemptAt: new Date(this.clock.now() + retryDelayMs(round)) })
        .where(eq(tmsWrites.id, row.id));
      await this.timeline(ndr, conversationId, "TMS_WRITE_PENDING", { action: write.action, round });
      this.deps.logger?.warn({ awb: ndr.awb, action: write.action, round }, "tms write left pending");
      return { ok: false, kind: "pending" };
    }
  }

  private async recordOptOut(ndr: NdrRow): Promise<void> {
    const phoneHash = createHash("sha256").update(ndr.customerPhone).digest("hex");
    await this.deps.db.insert(optOuts).values({ tmsAccountId: ndr.tmsAccountId, awb: ndr.awb, phoneHash }).onConflictDoNothing();
    await this.timeline(ndr, undefined, "OPTED_OUT", {});
  }

  private async save(conv: ConversationRow, ndr: NdrRow, next: ConversationSnapshot, lang: Language, write?: WriteRequest): Promise<void> {
    const resolved = next.state === "RESOLVED" && conv.state !== "RESOLVED";
    const outcome = resolved && write ? { action: write.action, payload: write.payload } : undefined;
    await this.deps.db
      .update(conversations)
      .set({
        state: next.state,
        language: lang,
        pendingOutcome: next.pending ?? null,
        draft: { draft: next.draft, asked: next.asked },
        clarifyCount: next.unclearCount,
        ...(outcome ? { outcome, resolvedAt: new Date(this.clock.now()) } : {}),
      })
      .where(eq(conversations.id, conv.id));

    if (next.state !== conv.state) {
      const events: Partial<Record<string, string>> = { RESOLVED: "RESOLVED", CLOSED_POLITELY: "CLOSED_POLITELY", HANDED_TO_OPS: "HANDED_TO_OPS", AWAITING_CONFIRMATION: "OUTCOME_PROPOSED" };
      const type = events[next.state];
      if (type) await this.timeline(ndr, conv.id, type, next.pending ? { action: next.pending.action } : {});
    }
  }

  private async timeline(ndr: NdrRow, conversationId: string | undefined, type: string, data: object): Promise<void> {
    await this.deps.db.insert(timelineEvents).values({ tmsAccountId: ndr.tmsAccountId, awb: ndr.awb, conversationId, type, data });
  }

  private async conversationFor(ndrRowId: number): Promise<ConversationRow | undefined> {
    const [row] = await this.deps.db.select().from(conversations).where(eq(conversations.ndrRowId, ndrRowId));
    return row;
  }

  private async botMessages(conversationId: string): Promise<string[]> {
    const rows = await this.deps.db
      .select({ text: messages.text })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), eq(messages.author, "bot")))
      .orderBy(asc(messages.id));
    return rows.map((r) => r.text);
  }

  private async mustLoad(conversationId: string): Promise<{ conv: ConversationRow; ndr: NdrRow }> {
    const loaded = await this.load(conversationId);
    if (!loaded) throw new ConversationNotFound(conversationId);
    return loaded;
  }

  private async load(conversationId: string): Promise<{ conv: ConversationRow; ndr: NdrRow } | undefined> {
    const [row] = await this.deps.db
      .select({ conv: conversations, ndr: ndrs })
      .from(conversations)
      .innerJoin(ndrs, eq(ndrs.id, conversations.ndrRowId))
      .where(eq(conversations.id, conversationId));
    return row;
  }
}

export class ConversationNotFound extends Error {
  constructor(id: string) {
    super(`No conversation ${id}`);
  }
}

export class OpsActionRefused extends Error {}

function toSnapshot(conv: ConversationRow, ndr: NdrRow): ConversationSnapshot {
  const stored = (conv.draft ?? {}) as { draft?: Draft; asked?: "want_it" };
  return {
    state: conv.state,
    reasonCode: ndr.reasonCode,
    brand: ndr.brand,
    city: ndr.address.city,
    pincode: ndr.address.pincode,
    draft: stored.draft ?? {},
    pending: (conv.pendingOutcome as WriteRequest | null) ?? undefined,
    unclearCount: conv.clarifyCount,
    asked: stored.asked,
  };
}
