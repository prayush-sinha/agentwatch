import { Router } from "express";
import type { AppEnv } from "../../config/env.js";
import type { AppMetrics } from "../../observability/metrics.js";
import type { WebhookJobPayload } from "../../shared/types.js";
import type { QueueBackend } from "../../worker/queue.js";

const VALID_EVENT_LABELS = new Set([
  "pull_request",
  "check_run",
  "check_suite",
  "workflow_run",
  "ping",
]);

const ACTIONABLE_EVENTS = new Set([
  "pull_request",
  "check_run",
  "check_suite",
  "workflow_run",
]);

const ACTIONABLE_PR_ACTIONS = new Set(["opened", "synchronize", "reopened"]);
const ACTIONABLE_CONCLUSIONS = new Set(["failure", "timed_out"]);
const REPO_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]+$/;

function isValidRepoSegment(value: string | undefined): value is string {
  return (
    value !== undefined &&
    value !== "." &&
    !value.includes("..") &&
    REPO_SEGMENT_PATTERN.test(value)
  );
}

type EventTypeLabel =
  | "pull_request"
  | "check_run"
  | "check_suite"
  | "workflow_run"
  | "ping"
  | "other";

function normalizeEventType(eventName: string): EventTypeLabel {
  return VALID_EVENT_LABELS.has(eventName)
    ? (eventName as EventTypeLabel)
    : "other";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

function extractConclusion(payload: Record<string, unknown>): string | undefined {
  const checkRun = asRecord(payload.check_run);
  const checkSuite = asRecord(payload.check_suite);
  const workflowRun = asRecord(payload.workflow_run);

  return (
    asNonEmptyString(checkRun?.conclusion) ??
    asNonEmptyString(checkSuite?.conclusion) ??
    asNonEmptyString(workflowRun?.conclusion) ??
    asNonEmptyString(payload.conclusion)
  );
}

function isActionableEvent(
  eventName: string,
  payload: Record<string, unknown>,
): boolean {
  if (eventName === "ping" || !ACTIONABLE_EVENTS.has(eventName)) {
    return false;
  }

  if (eventName === "pull_request") {
    const action = asNonEmptyString(payload.action);
    return action !== undefined && ACTIONABLE_PR_ACTIONS.has(action);
  }

  const conclusion = extractConclusion(payload);
  return conclusion !== undefined && ACTIONABLE_CONCLUSIONS.has(conclusion);
}

function extractPullRequestNumber(
  payload: Record<string, unknown>,
): number | undefined {
  const pullRequest = asRecord(payload.pull_request);
  const direct =
    asPositiveInt(pullRequest?.number) ?? asPositiveInt(payload.number);
  if (direct !== undefined) {
    return direct;
  }

  for (const key of ["check_run", "check_suite", "workflow_run"] as const) {
    const container = asRecord(payload[key]);
    const prs = container?.pull_requests;
    if (Array.isArray(prs) && prs.length > 0) {
      const firstPr = asRecord(prs[0]);
      const num = asPositiveInt(firstPr?.number);
      if (num !== undefined) {
        return num;
      }
    }
  }

  return undefined;
}

function extractHeadSha(payload: Record<string, unknown>): string | undefined {
  const pullRequest = asRecord(payload.pull_request);
  const prHead = asRecord(pullRequest?.head);
  const checkRun = asRecord(payload.check_run);
  const checkSuite = asRecord(payload.check_suite);
  const workflowRun = asRecord(payload.workflow_run);

  return (
    asNonEmptyString(prHead?.sha) ??
    asNonEmptyString(checkRun?.head_sha) ??
    asNonEmptyString(checkSuite?.head_sha) ??
    asNonEmptyString(workflowRun?.head_sha) ??
    asNonEmptyString(payload.after)
  );
}

function extractCheckRunId(
  payload: Record<string, unknown>,
): number | undefined {
  const checkRun = asRecord(payload.check_run);
  return asPositiveInt(checkRun?.id);
}

export function createWebhookRouter(deps: {
  env: AppEnv;
  queue: QueueBackend;
  metrics: AppMetrics;
}): Router {
  const { env, queue, metrics } = deps;
  const router = Router();

  router.post("/github", async (req, res, next) => {
    const startNs = process.hrtime.bigint();
    const traceId = req.traceId;

    try {
      const raw = Buffer.isBuffer(req.rawBody)
        ? req.rawBody
        : Buffer.isBuffer(req.body)
          ? req.body
          : null;

      if (raw === null || raw.length === 0) {
        res.status(400).json({ error: "Invalid JSON payload", traceId });
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch {
        res.status(400).json({ error: "Invalid JSON payload", traceId });
        return;
      }

      const payload = asRecord(parsed);
      if (payload === null) {
        res.status(400).json({ error: "Invalid JSON payload", traceId });
        return;
      }

      const deliveryId = asNonEmptyString(req.header("x-github-delivery"));
      const eventName = asNonEmptyString(req.header("x-github-event"));

      if (!deliveryId || !eventName) {
        metrics.webhookRejectedTotal.inc({ reason: "missing_headers" });
        res.status(400).json({
          error: "Missing X-GitHub-Delivery or X-GitHub-Event",
          traceId,
        });
        return;
      }

      const eventType = normalizeEventType(eventName);

      if (!isActionableEvent(eventName, payload)) {
        metrics.webhookRequestsTotal.inc({
          event_type: eventType,
          status: "ignored",
        });
        res.status(200).json({
          status: "ignored",
          event: eventName,
          traceId,
        });
        return;
      }

      const repoObj = asRecord(payload.repository);
      const fullName = asNonEmptyString(repoObj?.full_name);
      if (!fullName) {
        res.status(400).json({ error: "Invalid GitHub webhook payload", traceId });
        return;
      }

      const fullNameSegments = fullName.split("/");
      const [fallbackOwner, fallbackName] = fullNameSegments;
      const ownerObj = asRecord(repoObj?.owner);
      const owner =
        asNonEmptyString(ownerObj?.login) ?? asNonEmptyString(fallbackOwner);
      const name =
        asNonEmptyString(repoObj?.name) ?? asNonEmptyString(fallbackName);

      if (
        fullNameSegments.length !== 2 ||
        !isValidRepoSegment(fallbackOwner) ||
        !isValidRepoSegment(fallbackName) ||
        !isValidRepoSegment(owner) ||
        !isValidRepoSegment(name)
      ) {
        res.status(400).json({ error: "Invalid GitHub webhook payload", traceId });
        return;
      }

      let acquired: boolean;
      try {
        const ready = await queue.ping();
        if (!ready) {
          metrics.webhookRejectedTotal.inc({ reason: "redis_unavailable" });
          metrics.webhookRequestsTotal.inc({
            event_type: eventType,
            status: "error",
          });
          res.status(503).json({ error: "Queue backend unavailable", traceId });
          return;
        }
        acquired = await queue.acquireDedup(deliveryId, env.DEDUP_TTL_SECONDS);
      } catch (err) {
        req.log.error({ err, deliveryId }, "Redis unavailable during dedup");
        metrics.webhookRejectedTotal.inc({ reason: "redis_unavailable" });
        metrics.webhookRequestsTotal.inc({
          event_type: eventType,
          status: "error",
        });
        res.status(503).json({ error: "Queue backend unavailable", traceId });
        return;
      }

      if (!acquired) {
        metrics.webhookRequestsTotal.inc({
          event_type: eventType,
          status: "duplicate",
        });
        res.status(200).json({
          status: "duplicate",
          deliveryId,
          traceId,
        });
        return;
      }

      const jobPayload: WebhookJobPayload = {
        traceId,
        deliveryId,
        eventName,
        action: asNonEmptyString(payload.action),
        repository: {
          owner,
          name,
          fullName,
        },
        prNumber: extractPullRequestNumber(payload),
        headSha: extractHeadSha(payload),
        checkRunId: extractCheckRunId(payload),
        receivedAt: new Date().toISOString(),
      };

      let jobId: string;
      try {
        const enqueued = await queue.enqueue(jobPayload);
        jobId = enqueued.jobId;
      } catch (err) {
        await queue.releaseDedup(deliveryId).catch(() => {});
        req.log.error({ err, deliveryId }, "Queue enqueue failed");
        metrics.webhookRejectedTotal.inc({ reason: "redis_unavailable" });
        metrics.webhookRequestsTotal.inc({
          event_type: eventType,
          status: "error",
        });
        res.status(503).json({ error: "Queue backend unavailable", traceId });
        return;
      }

      const elapsedSeconds = Number(process.hrtime.bigint() - startNs) / 1e9;
      metrics.webhookDurationSeconds.observe(
        { status: "accepted" },
        elapsedSeconds,
      );
      metrics.webhookRequestsTotal.inc({
        event_type: eventType,
        status: "accepted",
      });

      res.status(202).json({
        traceId,
        jobId,
        status: "queued",
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
