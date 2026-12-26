import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConversationEngine } from "../agent/engine.js";
import { type Database, openDatabase } from "../db/client.js";
import { ManualClock } from "../lib/manualClock.js";
import { ingestNdr } from "../ndr/ingest.js";
import { ensureAccount } from "../tms/accounts.js";
import { TmsClient } from "../tms/client.js";
import { FakeTms, fakeNdr } from "../tms/fakeTms.js";
import { SlidingWindowLimiter } from "../tms/rateLimiter.js";
import { OpsAuth, parseOpsUsers } from "./auth.js";
import { registerChatRoutes } from "./chatRoutes.js";
import { BrandBook, DEFAULT_RULES } from "../agent/brands.js";
import { registerOpsRoutes } from "./opsRoutes.js";
import { registerPages } from "./pages.js";
import { registerTryRoutes } from "./tryRoutes.js";

const SECRET = "test-secret-at-least-32-characters-long";

let database: Database;
beforeAll(async () => {
  database = await openDatabase("pglite:memory");
}, 30_000);
afterAll(() => database?.close());

let seq = 0;
async function setup(opts: { sandboxDown?: boolean; brands?: BrandBook } = {}) {
  const n = ++seq;
  const clock = new ManualClock(); // Tue 22 Dec 2026, 10:00 IST
  const seeded = fakeNdr(n * 100, { reason_code: "COD_NOT_READY" });
  const tms = new FakeTms({ clock }).seed([seeded]);
  const fetchImpl: typeof fetch = async (input, init) =>
    opts.sandboxDown && String(input).includes("/v1/sandbox/ndr")
      ? new Response(JSON.stringify({ error: { code: "INTERNAL", message: "Unexpected error" } }), { status: 500 })
      : tms.fetch(input, init);
  const client = new TmsClient({ baseUrl: "https://tms.test", apiKey: "test-key", limiter: new SlidingWindowLimiter(28, 60_000, clock), clock, fetch: fetchImpl, random: () => 0.5, maxRetries: 0 });
  const accountId = await ensureAccount(database.db, `web-key-${n}`, SECRET);
  const engine = new ConversationEngine({ db: database.db, clientFor: async () => client, clock, brands: opts.brands });

  const app = Fastify();
  const auth = new OpsAuth(parseOpsUsers("desk:rescue-demo,ritu:rescue-demo"), SECRET, false);
  registerPages(app);
  registerChatRoutes(app, { db: database.db, engine });
  registerOpsRoutes(app, { db: database.db, engine, auth });
  registerTryRoutes(app, { db: database.db, engine, client, accountId });
  await app.ready();

  const json = async (method: "GET" | "POST", url: string, payload?: object, cookie?: string) => {
    const res = await app.inject({ method, url, payload, headers: cookie ? { cookie } : {} });
    return { status: res.statusCode, body: res.json(), headers: res.headers };
  };
  const login = async (user = "desk") => {
    const res = await json("POST", "/api/ops/login", { user, password: "rescue-demo" });
    return String(res.headers["set-cookie"]).split(";")[0]!;
  };
  const tryChat = async (reason = "FUTURE_DELIVERY_REQUESTED", language = "en", brand?: string) => {
    const res = await json("POST", "/api/try/ndr", { reason_code: reason, language, brand });
    expect(res.status).toBe(200);
    const token = res.body.chatUrl.split("/").pop() as string;
    const say = (text: string) => json("POST", `/api/chat/${token}/messages`, { text });
    const chat = async () => (await json("GET", `/api/chat/${token}`)).body;
    return { ...res.body, token, say, chat };
  };
  return { app, json, login, tryChat, seeded, accountId };
}

describe("Try it", () => {
  it("creates a sandbox NDR and opens the chat in the chosen language", async () => {
    const { tryChat } = await setup();
    const t = await tryChat("FUTURE_DELIVERY_REQUESTED", "hinglish");
    expect(t.source).toBe("sandbox");
    const chat = await t.chat();
    expect(chat.messages).toHaveLength(1);
    expect(chat.messages[0].from).toBe("bot");
  });

  it("falls back to an open NDR from the feed when the sandbox won't create one", async () => {
    const { tryChat, accountId, seeded } = await setup({ sandboxDown: true });
    await ingestNdr(database.db, accountId, seeded, "poll");
    const t = await tryChat("COD_NOT_READY");
    expect(t.source).toBe("feed");
    expect(t.awb).toBe(seeded.awb);
  });

  it("opens a chat for a chosen brand and follows that brand's rules", async () => {
    const brands = new BrandBook({ default: DEFAULT_RULES, brands: { Plum: { tone: "formal", actions: ["reattempt", "address", "rto"] } } });
    const { json, tryChat, accountId, seeded, login } = await setup({ brands });
    await ingestNdr(database.db, accountId, seeded, "poll"); // seeded is a Plum order
    const res = await json("POST", "/api/try/ndr", { reason_code: "COD_NOT_READY", language: "en", brand: "Nobody" });
    expect(res.status).toBe(503); // no open NDR for that brand

    const t = await tryChat("COD_NOT_READY", "en", "Plum");
    expect(t.source).toBe("feed");
    const opening = (await t.chat()).messages[0].text as string;
    expect(opening).toMatch(/^Hello, /);
    expect(opening).not.toContain("pay online");
    await t.say("can I pay online?");
    expect((await t.chat()).messages.at(-1).text).toMatch(/only be paid in cash/);

    const detail = (await json("GET", `/api/ops/conversations/${t.conversationId}`, undefined, await login())).body;
    expect(detail.brandRules).toMatchObject({ tone: "formal", actions: ["reattempt", "address", "rto"] });
  });
});

describe("customer chat", () => {
  it("answers the customer and rejects unknown links", async () => {
    const { tryChat, json } = await setup();
    const t = await tryChat();
    expect((await t.say("tomorrow evening please")).status).toBe(200);
    const chat = await t.chat();
    expect(chat.messages.map((m: { from: string }) => m.from)).toEqual(["bot", "me", "bot"]);
    expect((await json("GET", "/api/chat/not-a-real-token-at-all")).status).toBe(404);
  });

  it("serves the pages with a content security policy", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
    expect((await app.inject({ method: "GET", url: "/assets/console.js" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/assets/../package.json" })).statusCode).toBe(404);
  });
});

describe("ops console", () => {
  it("needs a login", async () => {
    const { json } = await setup();
    expect((await json("GET", "/api/ops/conversations")).status).toBe(401);
    expect((await json("POST", "/api/ops/login", { user: "desk", password: "wrong" })).status).toBe(401);
    expect((await json("GET", "/api/ops/conversations", undefined, "ops_session=desk.99999999999999.forged")).status).toBe(401);
  });

  it("takes over a chat, replies as the desk, and hands it back", async () => {
    const { tryChat, json, login } = await setup();
    const t = await tryChat();
    const cookie = await login("ritu");

    const list = await json("GET", "/api/ops/conversations?status=active", undefined, cookie);
    expect(list.body.conversations.map((c: { id: string }) => c.id)).toContain(t.conversationId);

    expect((await json("POST", `/api/ops/conversations/${t.conversationId}/takeover`, {}, cookie)).status).toBe(200);
    // Taken over, it moves from "In progress" to "Needs desk" and isn't listed twice.
    const ids = async (status: string) =>
      (await json("GET", `/api/ops/conversations?status=${status}`, undefined, cookie)).body.conversations.map((c: { id: string }) => c.id);
    expect(await ids("desk")).toContain(t.conversationId);
    expect(await ids("active")).not.toContain(t.conversationId);
    await t.say("hello? anyone there");
    // The bot stays quiet while the desk has the chat.
    expect((await t.chat()).messages.at(-1).from).toBe("me");

    await json("POST", `/api/ops/conversations/${t.conversationId}/messages`, { text: "Hi, this is Ritu from the desk." }, cookie);
    expect((await t.chat()).messages.at(-1)).toMatchObject({ from: "desk", text: "Hi, this is Ritu from the desk." });

    const detail = await json("GET", `/api/ops/conversations/${t.conversationId}`, undefined, cookie);
    expect(detail.body.takenOverBy).toBe("ritu");
    expect(detail.body.ndr.phone).toMatch(/^•+\d{4}$/);
    expect(detail.body.timeline.map((e: { type: string }) => e.type)).toEqual(expect.arrayContaining(["TAKEN_OVER", "OPS_MESSAGE_SENT"]));

    await json("POST", `/api/ops/conversations/${t.conversationId}/handback`, {}, cookie);
    await t.say("tomorrow evening");
    expect((await t.chat()).messages.at(-1).from).toBe("bot");
  });

  it("won't message a customer who said STOP", async () => {
    const { tryChat, json, login } = await setup();
    const t = await tryChat();
    await t.say("STOP");
    const cookie = await login();
    const res = await json("POST", `/api/ops/conversations/${t.conversationId}/messages`, { text: "Hello?" }, cookie);
    expect(res.status).toBe(409);
  });

  it("counts a confirmed re-attempt as rescued", async () => {
    const { tryChat, json, login } = await setup();
    const t = await tryChat();
    await t.say("tomorrow evening please");
    await t.say("yes");
    const m = (await json("GET", "/api/ops/metrics", undefined, await login())).body;
    expect(m.rescued).toBeGreaterThanOrEqual(1);
    expect(m.contacted).toBeGreaterThanOrEqual(m.rescued);
    // The opening message is a paid WhatsApp template; the confirmation replies are free.
    expect(m.cost.whatsapp.templates).toBeGreaterThanOrEqual(1);
    expect(m.cost.perRescueInr).toBeCloseTo(m.cost.totalInr / m.rescued, 6);
    expect(m.cost.perRescueInr).toBeLessThan(m.cost.targetInr);
  });
});
