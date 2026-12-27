import { Router } from "express";
import type { JobStatus } from "../../shared/types.js";
import type { QueueBackend } from "../../worker/queue.js";

const VALID_JOB_STATUSES = new Set<JobStatus>([
  "waiting",
  "active",
  "completed",
  "failed",
  "delayed",
]);

const INTEGER_PATTERN = /^-?\d+$/;

export function createAdminRouter(deps: { queue: QueueBackend }): Router {
  const { queue } = deps;
  const router = Router();

  router.get("/jobs", async (req, res, next) => {
    try {
      const rawStatus = req.query.status;
      let status: JobStatus | undefined;
      if (rawStatus !== undefined) {
        if (
          typeof rawStatus !== "string" ||
          !VALID_JOB_STATUSES.has(rawStatus as JobStatus)
        ) {
          res.status(400).json({
            error: "Invalid status filter",
            traceId: req.traceId,
          });
          return;
        }
        status = rawStatus as JobStatus;
      }

      const rawLimit = req.query.limit;
      let limit = 50;
      if (rawLimit !== undefined) {
        if (typeof rawLimit !== "string" || !INTEGER_PATTERN.test(rawLimit)) {
          res.status(400).json({
            error: "Invalid limit parameter",
            traceId: req.traceId,
          });
          return;
        }
        const parsed = Number.parseInt(rawLimit, 10);
        limit = Math.min(200, Math.max(1, parsed));
      }

      const { jobs, counts } = await queue.listJobs({ status, limit });
      res.status(200).json({
        jobs,
        counts,
        traceId: req.traceId,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/jobs/:id/replay", async (req, res, next) => {
    try {
      const jobId = req.params.id;
      if (!jobId) {
        res.status(400).json({
          error: "Missing job id",
          traceId: req.traceId,
        });
        return;
      }

      const result = await queue.replayJob(jobId);
      if (!result.ok) {
        if (result.reason === "not_found") {
          res.status(404).json({
            error: "Job not found",
            traceId: req.traceId,
          });
          return;
        }

        res.status(409).json({
          error: "Only failed/DLQ jobs can be replayed",
          status: result.currentStatus,
          traceId: req.traceId,
        });
        return;
      }

      res.status(202).json({
        jobId: result.jobId,
        replayedFromJobId: jobId,
        traceId: result.originalTraceId,
        status: "queued",
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
