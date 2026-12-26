import Fastify from "fastify";
import { BrandBook } from "./agent/brands.js";
import { ConversationEngine } from "./agent/engine.js";
import { registerEvalRoutes } from "./agent/evalRoutes.js";
import { GeminiExtractor } from "./agent/nlu/gemini.js";
import { loadEnv } from "./config/env.js";
import { openDatabase } from "./db/client.js";
import type { NdrRow } from "./ndr/ingest.js";
import { NdrPoller } from "./ndr/poller.js";
import { registerWebhookRoute, WebhookProcessor, webhookToken } from "./ndr/webhook.js";
import { accountKey, ensureAccount } from "./tms/accounts.js";
import { TmsClient } from "./tms/client.js";
import { LimiterRegistry, TMS_REQUESTS_PER_MINUTE } from "./tms/rateLimiter.js";
import { OpsAuth, parseOpsUsers } from "./web/auth.js";
import { registerChatRoutes } from "./web/chatRoutes.js";
import { registerOpsRoutes } from "./web/opsRoutes.js";
import { registerPages } from "./web/pages.js";
import { registerTryRoutes } from "./web/tryRoutes.js";

const env = loadEnv();
const database = await openDatabase(env.DATABASE_URL);
const { db } = database;

const app = Fastify({
  // Render puts a proxy in front; the real client IP (used by the throttles) is in X-Forwarded-For.
  trustProxy: true,
  logger: {
    level: "info",
    // Never log request bodies or auth headers: they can carry customer PII and API keys.
    redact: ["req.headers.authorization", "req.headers.cookie"],
    serializers: {
      // The webhook and chat URLs carry secret tokens; keep them out of the logs.
      req: (req) => ({
        method: req.method,
        url: req.url.replace(/^\/webhooks\/tms\/[^/?]+/, "/webhooks/tms/:token").replace(/^(\/api)?\/chat\/[^/?]+/, "$1/chat/:token"),
      }),
    },
  },
});

const limiters = new LimiterRegistry(TMS_REQUESTS_PER_MINUTE);
const tmsClientFor = (apiKey: string) =>
  new TmsClient({ baseUrl: env.TMS_BASE_URL, apiKey, limiter: limiters.for(apiKey), logger: app.log });

// One client per stored TMS key, so each key keeps its own rate limit.
const clients = new Map<number, Promise<TmsClient>>();
const clientForAccount = (accountId: number) => {
  let client = clients.get(accountId);
  if (!client) {
    client = accountKey(db, accountId, env.APP_SECRET).then(tmsClientFor);
    clients.set(accountId, client);
  }
  return client;
};

const llm = env.GEMINI_API_KEY && env.LLM_MODEL ? new GeminiExtractor({ apiKey: env.GEMINI_API_KEY, model: env.LLM_MODEL }) : undefined;
const brands = BrandBook.load();
const engine = new ConversationEngine({ db, clientFor: clientForAccount, llm, brands, logger: app.log.child({ component: "conversation" }) });

if (env.EVAL_HOOKS_ENABLED) {
  registerEvalRoutes(app, { db, engine, appSecret: env.APP_SECRET, clientForKey: tmsClientFor });
}

// Customer chat, ops console and the pages for both.
const opsUsers = parseOpsUsers(env.OPS_USERS ?? (env.NODE_ENV === "production" ? "" : "desk:rescue-demo,ritu:rescue-demo"));
const auth = new OpsAuth(opsUsers, env.APP_SECRET, env.NODE_ENV === "production");
registerPages(app);
registerChatRoutes(app, { db, engine });
registerOpsRoutes(app, { db, engine, auth });

// Background work: re-sending writes the TMS didn't answer, reminders, hand-offs for silent chats.
app.addHook("onReady", async () => engine.startJobs());

let poller: NdrPoller | undefined;
if (env.TMS_API_KEY) {
  const client = tmsClientFor(env.TMS_API_KEY);
  const accountId = await ensureAccount(db, env.TMS_API_KEY, env.APP_SECRET, "own");
  const log = app.log.child({ component: "ndr-intake" });

  // Every new NDR opens a conversation. A failure is logged and doesn't stop intake.
  const onNewNdr = (row: NdrRow) =>
    engine.start(row, "web").then(
      () => undefined,
      (err: Error) => log.warn({ awb: row.awb, err: err.message }, "could not open conversation"),
    );

  const token = webhookToken(env.APP_SECRET);
  const webhooks = new WebhookProcessor({ db, client, accountId, token, onNewNdr, logger: log });
  registerWebhookRoute(app, webhooks, token);
  registerTryRoutes(app, { db, engine, client, accountId, logger: log });

  poller = new NdrPoller({ db, client, accountId, onNewNdr, skipBacklog: true, logger: log });
  app.addHook("onReady", async () => {
    poller!.start();
    if (env.PUBLIC_BASE_URL) {
      // Best effort: the poller is the source we rely on.
      const url = `${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/webhooks/tms/${token}`;
      client.registerWebhook(url).then(
        () => log.info("tms webhook registered"),
        (err: Error) => log.warn({ err: err.message }, "tms webhook registration failed"),
      );
    }
  });
}

app.get("/health", async () => ({
  ok: true,
  db: database.kind,
  evalHooks: env.EVAL_HOOKS_ENABLED,
  tmsConfigured: Boolean(env.TMS_API_KEY),
  llmConfigured: Boolean(env.GEMINI_API_KEY && env.LLM_MODEL),
}));

app.addHook("onClose", async () => {
  poller?.stop();
  engine.stopJobs();
  await database.close();
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void app.close().then(() => process.exit(0)));
}

try {
  await app.listen({ port: env.PORT, host: "0.0.0.0" });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
