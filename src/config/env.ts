import { existsSync, readFileSync } from "node:fs";
import { parseEnv as parseDotenv } from "node:util";
import { z } from "zod";

// Empty strings in .env (e.g. `GEMINI_API_KEY=`) mean "not set".
const optionalString = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.string().optional(),
);

const bool = z
  .enum(["true", "false"])
  .default("false")
  .transform((v) => v === "true");

// Keep this in step with .env.example: add a variable only when a feature reads it.
const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().positive().default(3000),
    // Where the TMS can reach us; the webhook is registered only when this is set.
    PUBLIC_BASE_URL: z.preprocess((v) => (v === "" ? undefined : v), z.url().optional()),
    // Encrypts stored TMS keys. The dev default is for local use only.
    APP_SECRET: z.string().min(32).default("dev-only-secret-do-not-use-in-production"),
    DATABASE_URL: optionalString,
    TMS_BASE_URL: z.url().default("https://em6eedf3kv.ap-south-1.awsapprunner.com"),
    TMS_API_KEY: optionalString,
    GEMINI_API_KEY: optionalString,
    LLM_MODEL: optionalString,
    EVAL_HOOKS_ENABLED: bool,
    // Ops console logins, "name:password,name2:password2". Unset: the README test logins locally, console closed in production.
    OPS_USERS: optionalString,
  })
  .superRefine((env, ctx) => {
    // In production, fail fast on anything the live deployment cannot work without.
    if (env.NODE_ENV !== "production") return;
    for (const key of ["DATABASE_URL", "TMS_API_KEY", "GEMINI_API_KEY", "LLM_MODEL"] as const) {
      if (!env[key]) ctx.addIssue({ code: "custom", path: [key], message: "required in production" });
    }
    if (env.APP_SECRET.startsWith("dev-only")) {
      ctx.addIssue({ code: "custom", path: ["APP_SECRET"], message: "set a real secret in production" });
    }
  });

export type Env = z.infer<typeof envSchema>;

/** Parse and validate environment variables. Throws a readable error listing every problem. */
export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues
      .map((i) => `  - ${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return result.data;
}

/**
 * Apply a .env file over `target`. Values in the file win over variables already set,
 * so a stale machine-wide variable (e.g. an old GEMINI_API_KEY) can't silently shadow
 * the project's own value. Returns the names (never values) that were overridden.
 */
export function applyDotenv(contents: string, target: NodeJS.ProcessEnv): string[] {
  const overridden: string[] = [];
  for (const [key, value] of Object.entries(parseDotenv(contents))) {
    if (target[key] !== undefined && target[key] !== value) overridden.push(key);
    target[key] = value;
  }
  return overridden;
}

/**
 * Load .env if present (local development; hosts inject variables directly and have no
 * .env file) and validate.
 */
export function loadEnv(path = ".env"): Env {
  if (existsSync(path)) {
    const overridden = applyDotenv(readFileSync(path, "utf8"), process.env);
    if (overridden.length > 0) {
      console.warn(`[env] ${path} overrides variables already set on this machine: ${overridden.join(", ")}`);
    }
  }
  return parseEnv(process.env);
}
