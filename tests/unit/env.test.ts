import { describe, expect, it } from "vitest";
import { loadEnv } from "../../src/config/env.js";

const VALID_PROD_WEBHOOK_SECRET = "prod-webhook-secret-at-least-16-chars";
const VALID_PROD_JWT_SECRET = "prod-jwt-secret-at-least-16-chars";

describe("loadEnv / EnvSchema", () => {
  it('defaults REDIS_MODE to "memory" in test when REDIS_MODE and REDIS_URL are omitted', () => {
    const env = loadEnv({ NODE_ENV: "test" });

    expect(env.NODE_ENV).toBe("test");
    expect(env.REDIS_MODE).toBe("memory");
    expect(env.LOG_LEVEL).toBe("silent");
    expect(env.LOG_ASYNC).toBe(false);
  });

  it('defaults REDIS_MODE to "redis" in test when REDIS_URL is set', () => {
    const env = loadEnv({
      NODE_ENV: "test",
      REDIS_URL: "redis://localhost:6379",
    });

    expect(env.REDIS_MODE).toBe("redis");
    expect(env.REDIS_URL).toBe("redis://localhost:6379");
  });

  it("rejects REDIS_MODE=memory in production", () => {
    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        REDIS_MODE: "memory",
        GITHUB_WEBHOOK_SECRET: VALID_PROD_WEBHOOK_SECRET,
        JWT_SECRET: VALID_PROD_JWT_SECRET,
      }),
    ).toThrow(/REDIS_MODE/);
  });

  it("rejects missing, short, or default GITHUB_WEBHOOK_SECRET in production", () => {
    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        REDIS_MODE: "redis",
        JWT_SECRET: VALID_PROD_JWT_SECRET,
      }),
    ).toThrow(/GITHUB_WEBHOOK_SECRET/);

    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        REDIS_MODE: "redis",
        GITHUB_WEBHOOK_SECRET: "too-short",
        JWT_SECRET: VALID_PROD_JWT_SECRET,
      }),
    ).toThrow(/GITHUB_WEBHOOK_SECRET/);

    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        REDIS_MODE: "redis",
        GITHUB_WEBHOOK_SECRET: "dev-webhook-secret",
        JWT_SECRET: VALID_PROD_JWT_SECRET,
      }),
    ).toThrow(/GITHUB_WEBHOOK_SECRET/);
  });

  it("rejects missing, short, or default JWT_SECRET in production", () => {
    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        REDIS_MODE: "redis",
        GITHUB_WEBHOOK_SECRET: VALID_PROD_WEBHOOK_SECRET,
      }),
    ).toThrow(/JWT_SECRET/);

    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        REDIS_MODE: "redis",
        GITHUB_WEBHOOK_SECRET: VALID_PROD_WEBHOOK_SECRET,
        JWT_SECRET: "short-secret",
      }),
    ).toThrow(/JWT_SECRET/);

    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        REDIS_MODE: "redis",
        GITHUB_WEBHOOK_SECRET: VALID_PROD_WEBHOOK_SECRET,
        JWT_SECRET: "dev-jwt-secret-min-16-chars",
      }),
    ).toThrow(/JWT_SECRET/);
  });

  it("accepts valid production configuration and sets production defaults", () => {
    const env = loadEnv({
      NODE_ENV: "production",
      GITHUB_WEBHOOK_SECRET: VALID_PROD_WEBHOOK_SECRET,
      JWT_SECRET: VALID_PROD_JWT_SECRET,
    });

    expect(env.REDIS_MODE).toBe("redis");
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.LOG_ASYNC).toBe(true);
    expect(env.AGENT_MAX_STEPS).toBe(5);
    expect(env.AGENT_TIMEOUT_MS).toBe(30000);
    expect(env.AGENT_MAX_OUTPUT_TOKENS).toBe(1500);
  });

  it("requires GITHUB_TOKEN when GITHUB_MODE=live", () => {
    expect(() =>
      loadEnv({
        NODE_ENV: "test",
        GITHUB_MODE: "live",
      }),
    ).toThrow(/GITHUB_TOKEN/);

    expect(() =>
      loadEnv({
        NODE_ENV: "test",
        GITHUB_MODE: "live",
        GITHUB_TOKEN: "   ",
      }),
    ).toThrow(/GITHUB_TOKEN/);

    const env = loadEnv({
      NODE_ENV: "test",
      GITHUB_MODE: "live",
      GITHUB_TOKEN: "ghp_valid_token",
    });
    expect(env.GITHUB_MODE).toBe("live");
    expect(env.GITHUB_TOKEN).toBe("ghp_valid_token");
  });

  it("requires ANTHROPIC_API_KEY when ANTHROPIC_MODE=live", () => {
    expect(() =>
      loadEnv({
        NODE_ENV: "test",
        ANTHROPIC_MODE: "live",
      }),
    ).toThrow(/ANTHROPIC_API_KEY/);

    expect(() =>
      loadEnv({
        NODE_ENV: "test",
        ANTHROPIC_MODE: "live",
        ANTHROPIC_API_KEY: "",
      }),
    ).toThrow(/ANTHROPIC_API_KEY/);

    const env = loadEnv({
      NODE_ENV: "test",
      ANTHROPIC_MODE: "live",
      ANTHROPIC_API_KEY: "sk-ant-valid-key",
    });
    expect(env.ANTHROPIC_MODE).toBe("live");
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-valid-key");
  });
});
