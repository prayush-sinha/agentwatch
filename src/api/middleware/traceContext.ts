import crypto from "node:crypto";
import type { RequestHandler } from "express";
import { createRequestLogger, type AppLogger } from "../../observability/logger.js";

const VALID_TRACE_ID = /^[a-zA-Z0-9_-]{1,64}$/;

export function traceContext(logger: AppLogger): RequestHandler {
  return (req, res, next) => {
    const incoming = req.header("x-trace-id");
    const traceId =
      typeof incoming === "string" && VALID_TRACE_ID.test(incoming)
        ? incoming
        : crypto.randomUUID();

    req.traceId = traceId;
    req.log = createRequestLogger(logger, traceId);
    res.setHeader("X-Trace-Id", traceId);
    next();
  };
}
