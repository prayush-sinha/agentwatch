import { createHmac } from "node:crypto";
import express, { type Request, type Response } from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { traceContext } from "../../src/api/middleware/traceContext.js";
import { verifySignature } from "../../src/api/middleware/verifySignature.js";
import { createLogger } from "../../src/observability/logger.js";
import { createMetrics } from "../../src/observability/metrics.js";

const SECRET = "test-webhook-secret-12345";

function sign(secret: string, body: Buffer | string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function createSignatureTestApp(withRawParser = true) {
  const logger = createLogger({ LOG_LEVEL: "silent", LOG_ASYNC: false });
  const metrics = createMetrics();
  const app = express();

  app.use(traceContext(logger));
  if (withRawParser) {
    app.use(
      "/webhooks",
      express.raw({
        type: "*/*",
        limit: "1mb",
        verify: (req, _res, buf) => {
          (req as Request).rawBody = buf;
        },
      }),
    );
  } else {
    app.use("/webhooks", express.json());
  }

  app.post(
    "/webhooks/github",
    verifySignature(SECRET, metrics),
    (req: Request, res: Response) => {
      res.status(200).json({
        ok: true,
        hasRawBody: Buffer.isBuffer(req.rawBody),
        traceId: req.traceId,
      });
    },
  );

  return { app, metrics };
}

describe("verifySignature middleware", () => {
  it("passes valid HMAC-SHA256 raw-byte signature and preserves req.rawBody", async () => {
    const { app } = createSignatureTestApp();
    const payloadText = '{"action":"opened","zen":"keep it simple — 🚀"}';
    const rawPayload = Buffer.from(payloadText, "utf8");

    const res = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", sign(SECRET, rawPayload))
      .send(payloadText);

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.hasRawBody).toBe(true);
  });

  it("is sensitive to raw-body whitespace differences", async () => {
    const { app, metrics } = createSignatureTestApp();
    const compactPayload = '{"action":"opened","num":1}';
    const spacedPayload = '{ "action": "opened", "num": 1 }';

    const res = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", sign(SECRET, compactPayload))
      .send(spacedPayload);

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Invalid webhook signature");

    const metricText = await metrics.registry.metrics();
    expect(metricText).toContain(
      'agentwatch_webhook_rejected_total{reason="invalid_signature"} 1',
    );
  });

  it('returns 401 and increments webhookRejectedTotal{reason="missing_signature"} when header is missing', async () => {
    const { app, metrics } = createSignatureTestApp();

    const res = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .send('{"action":"opened"}');

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Missing X-Hub-Signature-256");

    const metricText = await metrics.registry.metrics();
    expect(metricText).toContain(
      'agentwatch_webhook_rejected_total{reason="missing_signature"} 1',
    );
    expect(metricText).toContain(
      'agentwatch_webhook_requests_total{event_type="other",status="rejected"} 1',
    );
  });

  it.each([
    ["wrong digest", sign("wrong-secret", '{"a":1}')],
    ["truncated signature", "sha256=deadbeef"],
    ["oversized signature", `${sign(SECRET, '{"a":1}')}abcd`],
    ["uppercase hex digest", sign(SECRET, '{"a":1}').toUpperCase()],
    [
      "non-sha256 prefix",
      `sha1=${createHmac("sha256", SECRET).update('{"a":1}').digest("hex")}`,
    ],
  ])(
    "returns 401 without RangeError on invalid signature (%s)",
    async (_label, badSignature) => {
      const { app, metrics } = createSignatureTestApp();

      const res = await request(app)
        .post("/webhooks/github")
        .set("Content-Type", "application/json")
        .set("X-Hub-Signature-256", badSignature)
        .send('{"a":1}');

      expect(res.status).toBe(401);
      expect(res.body.error).toBe("Invalid webhook signature");

      const metricText = await metrics.registry.metrics();
      expect(metricText).toContain(
        'agentwatch_webhook_rejected_total{reason="invalid_signature"} 1',
      );
    },
  );

  it("returns 401 safely (never 500) when rawBody is missing and body is non-Buffer", async () => {
    const { app, metrics } = createSignatureTestApp(false);
    const bodyStr = '{"action":"opened"}';

    const res = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", sign(SECRET, bodyStr))
      .send(bodyStr);

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Invalid webhook signature");

    const metricText = await metrics.registry.metrics();
    expect(metricText).toContain(
      'agentwatch_webhook_rejected_total{reason="invalid_signature"} 1',
    );
  });
});
