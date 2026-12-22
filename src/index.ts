import Fastify from "fastify";
import { loadEnv } from "./config/env.js";
import { openDatabase } from "./db/client.js";

const env = loadEnv();
const database = await openDatabase(env.DATABASE_URL);

const app = Fastify({
  logger: {
    level: "info",
    // Never log request bodies or auth headers: they can carry customer PII and API keys.
    redact: ["req.headers.authorization", "req.headers.cookie"],
  },
});

app.get("/health", async () => ({
  ok: true,
  db: database.kind,
  evalHooks: env.EVAL_HOOKS_ENABLED,
  tmsConfigured: Boolean(env.TMS_API_KEY),
  llmConfigured: Boolean(env.GEMINI_API_KEY && env.LLM_MODEL),
}));

app.addHook("onClose", () => database.close());
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void app.close().then(() => process.exit(0)));
}

try {
  await app.listen({ port: env.PORT, host: "0.0.0.0" });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
