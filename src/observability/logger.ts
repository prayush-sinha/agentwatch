import pino from "pino";
import type { AppEnv } from "../config/env.js";

export type AppLogger = pino.Logger;

const REDACT_PATHS = [
  "req.headers.authorization",
  'req.headers["x-hub-signature-256"]',
  "*.token",
  "*.secret",
  "*.apiKey",
];

export function createLogger(
  env: Pick<AppEnv, "LOG_LEVEL" | "LOG_ASYNC">,
): AppLogger {
  const options: pino.LoggerOptions = {
    level: env.LOG_LEVEL,
    redact: {
      paths: REDACT_PATHS,
      censor: "[REDACTED]",
    },
  };

  if (env.LOG_ASYNC) {
    const destination = pino.destination({ sync: false, minLength: 4096 });
    return pino(options, destination);
  }

  return pino(options);
}

export function createRequestLogger(
  logger: AppLogger,
  traceId: string,
): AppLogger {
  return logger.child({ trace_id: traceId });
}
