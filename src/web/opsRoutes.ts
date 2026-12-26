import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ConversationNotFound, OpsActionRefused, type ConversationEngine } from "../agent/engine.js";
import type { Db } from "../db/client.js";
import type { OpsAuth } from "./auth.js";
import { Throttle } from "./throttle.js";
import { conversationDetail, listConversations, metrics, STATUS_GROUPS, type StatusGroup } from "./views.js";

const loginBody = z.object({ user: z.string().trim().min(1).max(64), password: z.string().min(1).max(200) });
const replyBody = z.object({ text: z.string().trim().min(1).max(1000) });
const listQuery = z.object({
  status: z.enum(Object.keys(STATUS_GROUPS) as [StatusGroup, ...StatusGroup[]]).optional(),
  brand: z.string().max(64).optional(),
  reason: z.string().max(64).optional(),
  q: z.string().trim().max(64).optional(),
});

declare module "fastify" {
  interface FastifyRequest {
    opsUser?: string;
  }
}

export function registerOpsRoutes(app: FastifyInstance, deps: { db: Db; engine: ConversationEngine; auth: OpsAuth }): void {
  const { db, engine, auth } = deps;
  const loginTries = new Throttle(10, 10 * 60_000);

  app.post("/api/ops/login", async (req, reply) => {
    if (!auth.enabled) return reply.code(503).send({ error: "Console logins aren't set up (OPS_USERS)." });
    if (!loginTries.take(req.ip)) return reply.code(429).send({ error: "Too many tries. Wait a few minutes." });
    const body = loginBody.safeParse(req.body);
    const user = body.success ? auth.check(body.data.user, body.data.password) : undefined;
    if (!user) return reply.code(401).send({ error: "Wrong user name or password." });
    auth.login(reply, user);
    return { user };
  });

  app.post("/api/ops/logout", async (_req, reply) => {
    auth.logout(reply);
    return { ok: true };
  });

  app.register(async (scope) => {
    scope.addHook("onRequest", async (req, reply) => {
      const user = auth.user(req);
      if (!user) return reply.code(401).send({ error: "Please log in." });
      req.opsUser = user;
    });

    scope.get("/api/ops/me", async (req) => ({ user: req.opsUser }));

    scope.get("/api/ops/metrics", async () => metrics(db));

    scope.get("/api/ops/conversations", async (req, reply) => {
      const q = listQuery.safeParse(req.query);
      if (!q.success) return reply.code(400).send({ error: "Bad filter" });
      return { conversations: await listConversations(db, { ...q.data, q: q.data.q || undefined }) };
    });

    scope.get<{ Params: { id: string } }>("/api/ops/conversations/:id", async (req, reply) => {
      const detail = await conversationDetail(db, req.params.id);
      if (!detail) return reply.code(404).send({ error: "No such conversation" });
      return { ...detail, brandRules: engine.brandRules(detail.ndr.brand) };
    });

    const act = (fn: (id: string, user: string, text?: string) => Promise<void>, needsText = false) =>
      async (req: { params: { id: string }; body: unknown; opsUser?: string }, reply: { code(c: number): { send(b: unknown): unknown } }) => {
        let text: string | undefined;
        if (needsText) {
          const body = replyBody.safeParse(req.body);
          if (!body.success) return reply.code(400).send({ error: "Type a message first." });
          text = body.data.text;
        }
        try {
          await fn(req.params.id, req.opsUser!, text);
          return { ok: true };
        } catch (err) {
          if (err instanceof ConversationNotFound) return reply.code(404).send({ error: "No such conversation" });
          if (err instanceof OpsActionRefused) return reply.code(409).send({ error: err.message });
          throw err;
        }
      };

    scope.post<{ Params: { id: string } }>("/api/ops/conversations/:id/takeover", act((id, user) => engine.takeOver(id, user)));
    scope.post<{ Params: { id: string } }>("/api/ops/conversations/:id/handback", act((id, user) => engine.handBack(id, user)));
    scope.post<{ Params: { id: string } }>(
      "/api/ops/conversations/:id/messages",
      { bodyLimit: 4096 },
      act((id, user, text) => engine.opsReply(id, user, text!), true),
    );
  });
}
