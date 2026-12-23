import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { ingestNdr } from "../ndr/ingest.js";
import { ensureAccount } from "../tms/accounts.js";
import type { TmsClient } from "../tms/client.js";
import { TmsHttpError } from "../tms/errors.js";
import { ConversationNotFound, type ConversationEngine } from "./engine.js";

// The two test hooks from the brief, with the exact paths and fields. The evaluators play the
// customer and then check their own TMS, so the NDR is read with the key they send, and a reply
// only comes back once any TMS write for that message has finished.

const startBody = z.object({ awb: z.string().trim().min(4).max(40), tms_api_key: z.string().trim().min(8).max(200) });
const messageBody = z.object({ text: z.string().trim().min(1).max(2000) });

export interface EvalRouteDeps {
  db: Db;
  engine: ConversationEngine;
  appSecret: string;
  clientForKey: (apiKey: string) => TmsClient;
}

export function registerEvalRoutes(app: FastifyInstance, deps: EvalRouteDeps): void {
  app.post("/api/eval/conversations", async (req, reply) => {
    const body = startBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "Send {\"awb\", \"tms_api_key\"}" });
    const { awb, tms_api_key } = body.data;

    let event;
    try {
      event = await deps.clientForKey(tms_api_key).getNdrByAwb(awb, "write");
    } catch (err) {
      if (err instanceof TmsHttpError && (err.status === 401 || err.status === 403)) {
        return reply.code(400).send({ error: "The TMS rejected that tms_api_key" });
      }
      req.log.warn({ err: (err as Error).message }, "eval: tms read failed");
      return reply.code(502).send({ error: "The TMS didn't answer. Please try again." });
    }
    if (!event) return reply.code(404).send({ error: `No NDR for AWB ${awb} with that key` });

    const accountId = await ensureAccount(deps.db, tms_api_key, deps.appSecret, "eval");
    const { row } = await ingestNdr(deps.db, accountId, event, "eval");
    const started = await deps.engine.start(row, "eval");
    return reply.code(started.created ? 201 : 200).send({
      conversation_id: started.conversationId,
      messages: started.messages.map((text) => ({ text })),
    });
  });

  app.post<{ Params: { id: string } }>("/api/eval/conversations/:id/messages", async (req, reply) => {
    const body = messageBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "Send {\"text\"}" });
    try {
      const texts = await deps.engine.handleMessage(req.params.id, body.data.text);
      return { messages: texts.map((text) => ({ text })) };
    } catch (err) {
      if (err instanceof ConversationNotFound) return reply.code(404).send({ error: "No such conversation" });
      throw err;
    }
  });
}
