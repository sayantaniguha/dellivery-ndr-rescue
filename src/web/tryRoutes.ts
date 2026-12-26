import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ConversationEngine } from "../agent/engine.js";
import type { Db } from "../db/client.js";
import { conversations, ndrs } from "../db/schema.js";
import { ingestNdr, type NdrRow } from "../ndr/ingest.js";
import type { TmsClient } from "../tms/client.js";
import { Throttle } from "./throttle.js";

/**
 * "Try it": opens a chat on a test NDR so anyone can play the customer without setting anything up.
 * It asks the TMS sandbox for a fresh NDR. If the sandbox won't create one, it uses an open NDR
 * from the feed that has no conversation yet. Picking a brand always uses the feed: the sandbox
 * can't set one.
 */

export const REASONS = ["CUSTOMER_NOT_REACHABLE", "ADDRESS_ISSUE", "COD_NOT_READY", "FUTURE_DELIVERY_REQUESTED", "CUSTOMER_REFUSED"] as const;
const body = z.object({ reason_code: z.enum(REASONS), language: z.enum(["en", "hinglish", "hi", "ta"]), brand: z.string().max(60).optional() });
const SANDBOX_COOLDOWN_MS = 10 * 60_000;

export interface TryDeps {
  db: Db;
  engine: ConversationEngine;
  client: TmsClient;
  accountId: number;
  logger?: { warn(obj: object, msg: string): void };
  now?: () => number;
}

export function registerTryRoutes(app: FastifyInstance, deps: TryDeps): void {
  const { db, engine, client, accountId, logger } = deps;
  const now = deps.now ?? Date.now;
  const perIp = new Throttle(5, 10 * 60_000, now);
  const overall = new Throttle(40, 10 * 60_000, now);
  let sandboxDownUntil = 0;

  async function fromSandbox(reason: string, language: string): Promise<NdrRow | undefined> {
    if (now() < sandboxDownUntil) return undefined;
    try {
      // The sandbox knows en/hi/ta; Hinglish customers are Hindi speakers writing in Latin script.
      // One retry only: someone is waiting on the button, and the feed is a good fallback.
      const event = await client.createSandboxNdr({ reason_code: reason, language: language === "hinglish" ? "hi" : language }, { maxRetries: 1 });
      return (await ingestNdr(db, accountId, event, "sandbox")).row;
    } catch (err) {
      sandboxDownUntil = now() + SANDBOX_COOLDOWN_MS;
      logger?.warn({ err: (err as Error).message }, "sandbox would not create an NDR, using one from the feed");
      return undefined;
    }
  }

  async function fromFeed(reason: string, brand?: string): Promise<NdrRow | undefined> {
    const candidates = await db
      .select({ ndr: ndrs })
      .from(ndrs)
      .leftJoin(conversations, eq(conversations.ndrRowId, ndrs.id))
      .where(and(eq(ndrs.tmsAccountId, accountId), eq(ndrs.reasonCode, reason), brand ? eq(ndrs.brand, brand) : undefined, isNull(conversations.id)))
      .orderBy(sql`random()`)
      .limit(5);
    for (const { ndr } of candidates) {
      // Our copy may be stale: only use one the TMS still has open.
      const live = await client.getNdrByAwb(ndr.awb, "read").catch(() => undefined);
      if (live?.status === "open") return ndr;
    }
    return undefined;
  }

  app.post("/api/try/ndr", async (req, reply) => {
    const parsed = body.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Pick a failure reason and a language." });
    if (!perIp.take(req.ip) || !overall.take("all")) {
      return reply.code(429).send({ error: "Lots of test chats have been opened just now. Please try again in a few minutes." });
    }
    const { reason_code, language, brand } = parsed.data;
    const sandbox = brand ? undefined : await fromSandbox(reason_code, language);
    const ndr = sandbox ?? (await fromFeed(reason_code, brand));
    if (!ndr) return reply.code(503).send({ error: "Couldn't get a test NDR from the TMS right now. Please try again." });

    const started = await engine.start(ndr, "web", { language });
    return {
      awb: ndr.awb,
      source: sandbox ? "sandbox" : "feed",
      conversationId: started.conversationId,
      chatUrl: `/chat/${started.chatToken}`,
    };
  });
}
