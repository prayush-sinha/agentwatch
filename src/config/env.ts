import { z } from "zod";

const DEV_WEBHOOK_SECRET = "dev-webhook-secret";
const DEV_JWT_SECRET = "dev-jwt-secret-min-16-chars";

const BooleanStringSchema = z.preprocess((val) => {
  if (val === "true" || val === true) return true;
  if (val === "false" || val === false) return false;
  return val;
}, z.boolean());

const OptionalSecretSchema = z.preprocess(
  (val) => (val === "" ? undefined : val),
  z.string().optional(),
);

const BaseEnvSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  WORKER_METRICS_PORT: z.coerce.number().int().min(1).max(65535).default(9091),
  REDIS_MODE: z.enum(["redis", "memory"]).optional(),
  REDIS_URL: z.string().min(1).optional(),
  GITHUB_WEBHOOK_SECRET: z.string().min(1).optional(),
  JWT_SECRET: z.string().min(16).optional(),
  GITHUB_MODE: z.enum(["mock", "live"]).default("mock"),
  GITHUB_TOKEN: OptionalSecretSchema,
  ANTHROPIC_MODE: z.enum(["mock", "live"]).default("mock"),
  ANTHROPIC_API_KEY: OptionalSecretSchema,
  ANTHROPIC_MODEL: z.string().min(1).default("claude-sonnet-4-20250514"),
  AGENT_MAX_STEPS: z.coerce.number().int().min(1).max(10).default(5),
  AGENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(120000).default(30000),
  AGENT_MAX_OUTPUT_TOKENS: z.coerce
    .number()
    .int()
    .min(100)
    .max(4096)
    .default(1500),
  QUEUE_NAME: z.string().min(1).default("agentwatch-webhooks"),
  QUEUE_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  QUEUE_BACKOFF_MS: z.coerce.number().int().min(10).max(60000).default(1000),
  DEDUP_TTL_SECONDS: z.coerce.number().int().min(1).default(86400),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .optional(),
  LOG_ASYNC: BooleanStringSchema.optional(),
});

export const EnvSchema = BaseEnvSchema.superRefine((data, ctx) => {
  if (data.NODE_ENV === "production") {
    const effectiveRedisMode = data.REDIS_MODE ?? "redis";
    if (effectiveRedisMode !== "redis") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["REDIS_MODE"],
        message: 'REDIS_MODE must be "redis" in production',
      });
    }

    if (
      !data.GITHUB_WEBHOOK_SECRET ||
      data.GITHUB_WEBHOOK_SECRET.length < 16 ||
      data.GITHUB_WEBHOOK_SECRET === DEV_WEBHOOK_SECRET
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["GITHUB_WEBHOOK_SECRET"],
        message:
          "GITHUB_WEBHOOK_SECRET must be explicitly set (>=16 chars, not dev default) in production",
      });
    }

    if (
      !data.JWT_SECRET ||
      data.JWT_SECRET.length < 16 ||
      data.JWT_SECRET === DEV_JWT_SECRET
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["JWT_SECRET"],
        message:
          "JWT_SECRET must be explicitly set (>=16 chars, not dev default) in production",
      });
    }
  }

  if (
    data.GITHUB_MODE === "live" &&
    (!data.GITHUB_TOKEN || data.GITHUB_TOKEN.trim().length === 0)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["GITHUB_TOKEN"],
      message: 'GITHUB_TOKEN is required when GITHUB_MODE is "live"',
    });
  }

  if (
    data.ANTHROPIC_MODE === "live" &&
    (!data.ANTHROPIC_API_KEY || data.ANTHROPIC_API_KEY.trim().length === 0)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["ANTHROPIC_API_KEY"],
      message: 'ANTHROPIC_API_KEY is required when ANTHROPIC_MODE is "live"',
    });
  }
}).transform((data) => {
  const REDIS_MODE =
    data.REDIS_MODE ??
    (data.NODE_ENV === "test" && data.REDIS_URL === undefined
      ? "memory"
      : "redis");

  return {
    ...data,
    REDIS_MODE,
    REDIS_URL: data.REDIS_URL ?? "redis://localhost:6379",
    GITHUB_WEBHOOK_SECRET: data.GITHUB_WEBHOOK_SECRET ?? DEV_WEBHOOK_SECRET,
    JWT_SECRET: data.JWT_SECRET ?? DEV_JWT_SECRET,
    LOG_LEVEL: data.LOG_LEVEL ?? (data.NODE_ENV === "test" ? "silent" : "info"),
    LOG_ASYNC: data.LOG_ASYNC ?? data.NODE_ENV === "production",
  };
});

export type AppEnv = z.infer<typeof EnvSchema>;

export function loadEnv(
  source: Record<string, string | undefined> = process.env,
): AppEnv {
  return EnvSchema.parse(source);
}
