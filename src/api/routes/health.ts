import { Router } from "express";
import type { AppMetrics } from "../../observability/metrics.js";
import type { QueueBackend } from "../../worker/queue.js";

export function createHealthRouter(deps: {
  queue: QueueBackend;
  metrics: AppMetrics;
}): Router {
  const { queue, metrics } = deps;
  const router = Router();

  router.get("/health", (_req, res) => {
    res.status(200).json({
      status: "ok",
      service: "gateway-api",
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  router.get("/ready", async (_req, res) => {
    try {
      const ok = await queue.ping();
      if (ok) {
        res.status(200).json({ status: "ready", redis: "ok" });
        return;
      }
    } catch {
      // Fall through to 503 response.
    }
    res.status(503).json({ status: "not_ready", redis: "unavailable" });
  });

  router.get("/metrics", async (_req, res, next) => {
    try {
      try {
        const counts = await queue.getQueueCounts();
        metrics.queueDepth.set({ state: "waiting" }, counts.waiting);
        metrics.queueDepth.set({ state: "active" }, counts.active);
        metrics.queueDepth.set({ state: "failed" }, counts.failed);
        metrics.queueDepth.set({ state: "delayed" }, counts.delayed);
      } catch {
        // Best-effort gauge refresh so /metrics responds even if Redis is down.
      }

      res.setHeader("Content-Type", metrics.registry.contentType);
      res.status(200).send(await metrics.registry.metrics());
    } catch (err) {
      next(err);
    }
  });

  return router;
}
