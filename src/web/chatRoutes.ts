import { and, asc, eq, gt, ne } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ConversationEngine } from "../agent/engine.js";
import type { Db } from "../db/client.js";
import { conversations, messages, ndrs } from "../db/schema.js";
import { Throttle } from "./throttle.js";

/**
 * The customer's side of the chat, reached through the unguessable link in `chat_token`.
 * The page polls for new messages, so replies from the desk and reminders show up too.
 */

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const messageBody = z.object({ text: z.string().trim().min(1).max(1000) });
const FROM = { customer: "me", bot: "bot", ops: "desk" } as const;

export function registerChatRoutes(app: FastifyInstance, deps: { db: Db; engine: ConversationEngine }): void {
  const { db, engine } = deps;
  const perChat = new Throttle(20, 60_000);
  const perIp = new Throttle(60, 60_000);

  const find = async (token: string) => {
    if (!tokenSchema.safeParse(token).success) return undefined;
    const [row] = await db
      .select({ id: conversations.id, state: conversations.state, brand: ndrs.brand, awb: ndrs.awb })
      .from(conversations)
      .innerJoin(ndrs, eq(ndrs.id, conversations.ndrRowId))
      .where(eq(conversations.chatToken, token));
    return row;
  };

  app.get<{ Params: { token: string }; Querystring: { after?: string } }>("/api/chat/:token", async (req, reply) => {
    const conv = await find(req.params.token);
    if (!conv) return reply.code(404).send({ error: "This chat link isn't valid." });
    const after = Number(req.query.after) || 0;
    const rows = await db
      .select({ id: messages.id, author: messages.author, text: messages.text, at: messages.createdAt })
      .from(messages)
      .where(and(eq(messages.conversationId, conv.id), gt(messages.id, after), ne(messages.author, "system")))
      .orderBy(asc(messages.id));
    return {
      brand: conv.brand,
      awb: conv.awb,
      optedOut: conv.state === "OPTED_OUT",
      messages: rows.map((m) => ({ id: m.id, from: FROM[m.author as keyof typeof FROM], text: m.text, at: m.at })),
    };
  });

  app.post<{ Params: { token: string } }>("/api/chat/:token/messages", { bodyLimit: 4096 }, async (req, reply) => {
    const body = messageBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "Type a message first." });
    const conv = await find(req.params.token);
    if (!conv) return reply.code(404).send({ error: "This chat link isn't valid." });
    if (!perChat.take(conv.id) || !perIp.take(req.ip)) {
      return reply.code(429).send({ error: "You're sending messages very fast. Please wait a minute." });
    }
    await engine.handleMessage(conv.id, body.data.text);
    return { ok: true };
  });
}
