import { describe, expect, it } from "vitest";
import { applyDotenv, parseEnv } from "./env.js";

describe("applyDotenv", () => {
  it("lets .env values win over variables already set on the machine", () => {
    const target: NodeJS.ProcessEnv = { GEMINI_API_KEY: "stale-machine-key", PORT: "3000" };
    const overridden = applyDotenv("GEMINI_API_KEY=project-key\nPORT=3000\nLLM_MODEL=m\n", target);
    expect(target.GEMINI_API_KEY).toBe("project-key");
    expect(target.LLM_MODEL).toBe("m");
    // Only names whose value actually changed are reported; values are never returned.
    expect(overridden).toEqual(["GEMINI_API_KEY"]);
  });
});

describe("parseEnv", () => {
  it("applies defaults in development", () => {
    const env = parseEnv({});
    expect(env.PORT).toBe(3000);
    expect(env.TMS_BASE_URL).toBe("https://em6eedf3kv.ap-south-1.awsapprunner.com");
    expect(env.EVAL_HOOKS_ENABLED).toBe(false);
  });

  it("treats empty strings as unset", () => {
    const env = parseEnv({ GEMINI_API_KEY: "", TMS_API_KEY: "  " });
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.TMS_API_KEY).toBeUndefined();
  });

  it("parses boolean flags", () => {
    expect(parseEnv({ EVAL_HOOKS_ENABLED: "true" }).EVAL_HOOKS_ENABLED).toBe(true);
    expect(() => parseEnv({ EVAL_HOOKS_ENABLED: "yes" })).toThrow(/EVAL_HOOKS_ENABLED/);
  });

  it("requires secrets in production and lists every missing one", () => {
    expect(() => parseEnv({ NODE_ENV: "production" })).toThrow(
      /DATABASE_URL[\s\S]*TMS_API_KEY[\s\S]*GEMINI_API_KEY[\s\S]*LLM_MODEL[\s\S]*APP_SECRET/,
    );
  });

  it("accepts a complete production config", () => {
    const env = parseEnv({
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://u:p@host/db",
      TMS_API_KEY: "tms-key",
      GEMINI_API_KEY: "gemini-key",
      LLM_MODEL: "some-flash-model",
      APP_SECRET: "x".repeat(32),
    });
    expect(env.NODE_ENV).toBe("production");
  });
});
