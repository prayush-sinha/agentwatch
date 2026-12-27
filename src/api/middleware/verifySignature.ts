import { createHmac, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import type { AppMetrics } from "../../observability/metrics.js";

const SIGNATURE_PATTERN = /^sha256=[0-9a-f]{64}$/;

export function verifySignature(
  secret: string,
  metrics: Pick<AppMetrics, "webhookRejectedTotal" | "webhookRequestsTotal">,
): RequestHandler {
  return (req, res, next) => {
    const sigHeader = req.header("x-hub-signature-256");
    if (sigHeader === undefined) {
      metrics.webhookRejectedTotal.inc({ reason: "missing_signature" });
      metrics.webhookRequestsTotal.inc({ event_type: "other", status: "rejected" });
      res.status(401).json({
        error: "Missing X-Hub-Signature-256",
        traceId: req.traceId,
      });
      return;
    }

    const raw = Buffer.isBuffer(req.rawBody)
      ? req.rawBody
      : Buffer.isBuffer(req.body)
        ? req.body
        : null;

    if (raw === null || !SIGNATURE_PATTERN.test(sigHeader)) {
      metrics.webhookRejectedTotal.inc({ reason: "invalid_signature" });
      metrics.webhookRequestsTotal.inc({ event_type: "other", status: "rejected" });
      res.status(401).json({
        error: "Invalid webhook signature",
        traceId: req.traceId,
      });
      return;
    }

    const expectedHex = createHmac("sha256", secret).update(raw).digest("hex");
    const expected = Buffer.from(`sha256=${expectedHex}`, "utf8");
    const actual = Buffer.from(sigHeader, "utf8");

    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      metrics.webhookRejectedTotal.inc({ reason: "invalid_signature" });
      metrics.webhookRequestsTotal.inc({ event_type: "other", status: "rejected" });
      res.status(401).json({
        error: "Invalid webhook signature",
        traceId: req.traceId,
      });
      return;
    }

    next();
  };
}
