import Fastify from "fastify";
import { loadEnv } from "./config/env.js";
import { openDatabase } from "./db/client.js";
import { NdrPoller } from "./ndr/poller.js";
import { registerWebhookRoute, WebhookProcessor, webhookToken } from "./ndr/webhook.js";
import { ensureAccount } from "./tms/accounts.js";
import { TmsClient } from "./tms/client.js";
import { LimiterRegistry, TMS_REQUESTS_PER_MINUTE } from "./tms/rateLimiter.js";

const env = loadEnv();
const database = await openDatabase(env.DATABASE_URL);
const { db } = database;

const app = Fastify({
  logger: {
    level: "info",
    // Never log request bodies or auth headers: they can carry customer PII and API keys.
    redact: ["req.headers.authorization", "req.headers.cookie"],
    serializers: {
      // The webhook URL carries a secret token; keep it out of the logs.
      req: (req) => ({ method: req.method, url: req.url.replace(/^\/webhooks\/tms\/[^/?]+/, "/webhooks/tms/:token") }),
    },
  },
});

const limiters = new LimiterRegistry(TMS_REQUESTS_PER_MINUTE);
const tmsClientFor = (apiKey: string) =>
  new TmsClient({ baseUrl: env.TMS_BASE_URL, apiKey, limiter: limiters.for(apiKey), logger: app.log });

let poller: NdrPoller | undefined;
if (env.TMS_API_KEY) {
  const client = tmsClientFor(env.TMS_API_KEY);
  const accountId = await ensureAccount(db, env.TMS_API_KEY, env.APP_SECRET, "own");
  const log = app.log.child({ component: "ndr-intake" });

  const token = webhookToken(env.APP_SECRET);
  const webhooks = new WebhookProcessor({ db, client, accountId, token, logger: log });
  registerWebhookRoute(app, webhooks, token);

  poller = new NdrPoller({ db, client, accountId, logger: log });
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
