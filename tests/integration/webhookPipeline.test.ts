import { createHmac, randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/api/server.js";
import { loadEnv, type AppEnv } from "../../src/config/env.js";
import { createLogger } from "../../src/observability/logger.js";
import { createMetrics } from "../../src/observability/metrics.js";
import type { JobRecord, JobStatus } from "../../src/shared/types.js";
import { createLlmClient } from "../../src/worker/harness/agentLoop.js";
import { MockGitHubClient } from "../../src/worker/harness/githubClient.js";
import { createJobProcessor } from "../../src/worker/processor.js";
import {
  createQueueBackend,
  QueueUnavailableError,
  type QueueBackend,
} from "../../src/worker/queue.js";

const WEBHOOK_SECRET = "integration-webhook-secret-16chars";
const JWT_SECRET = "integration-jwt-secret-16chars";

function signPayload(payload: string): string {
  return `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(Buffer.from(payload, "utf8")).digest("hex")}`;
}

async function signAdminJwt(role: "admin" | "viewer"): Promise<string> {
  const key = new TextEncoder().encode(JWT_SECRET);
  return new SignJWT({ sub: `user-${role}`, role })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("5m")
    .sign(key);
}

function createTestEnv(): AppEnv {
  return loadEnv({
    NODE_ENV: "test",
    REDIS_MODE: process.env.REDIS_URL ? "redis" : "memory",
    REDIS_URL: process.env.REDIS_URL,
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    JWT_SECRET,
    GITHUB_MODE: "mock",
    ANTHROPIC_MODE: "mock",
    QUEUE_NAME: `agentwatch-test-${randomUUID()}`,
    QUEUE_MAX_ATTEMPTS: "3",
    QUEUE_BACKOFF_MS: "25",
    WORKER_CONCURRENCY: "4",
    LOG_LEVEL: "silent",
    LOG_ASYNC: "false",
  });
}

async function waitForJob(
  queue: QueueBackend,
  predicate: (jobs: JobRecord[]) => JobRecord | undefined,
  timeoutMs = 5_000,
): Promise<JobRecord> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { jobs } = await queue.listJobs({ limit: 50 });
    const match = predicate(jobs);
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for job condition`);
}

function buildPullRequestPayload(prNumber = 101): string {
  return JSON.stringify({
    action: "opened",
    number: prNumber,
    pull_request: {
      number: prNumber,
      head: { sha: "abc1234" },
    },
    repository: {
      name: "demo-repo",
      full_name: "acme/demo-repo",
      owner: { login: "acme" },
    },
  });
}

describe("AgentWatch webhook pipeline integration", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  function setupHarness(options?: {
    simulateRedisDown?: () => boolean;
    failEnqueueOnce?: boolean;
  }) {
    const env = createTestEnv();
    const logger = createLogger(env);
    const metrics = createMetrics();
    const realQueue = createQueueBackend(env, {
      simulateRedisDown: options?.simulateRedisDown,
    });

    let failOnce = options?.failEnqueueOnce ?? false;
    const queue: QueueBackend = options?.failEnqueueOnce
      ? {
          ping: () => realQueue.ping(),
          acquireDedup: (id, ttl) => realQueue.acquireDedup(id, ttl),
          releaseDedup: (id) => realQueue.releaseDedup(id),
          enqueue: async (payload) => {
            if (failOnce) {
              failOnce = false;
              throw new QueueUnavailableError("Simulated enqueue outage");
            }
            return realQueue.enqueue(payload);
          },
          listJobs: (filter) => realQueue.listJobs(filter),
          getJob: (id) => realQueue.getJob(id),
          replayJob: (id) => realQueue.replayJob(id),
          getQueueCounts: () => realQueue.getQueueCounts(),
          startWorker: (h, c, onFail) => realQueue.startWorker(h, c, onFail),
          close: () => realQueue.close(),
        }
      : realQueue;

    const githubClient = new MockGitHubClient();
    const llmClient = createLlmClient(env);
    const processor = createJobProcessor({
      env,
      githubClient,
      llmClient,
      logger,
      metrics,
    });

    cleanups.push(() => queue.close());

    const app = createApp({ env, queue, logger, metrics });
    return { env, app, queue, metrics, githubClient, processor };
  }

  it("checks signature before JSON.parse, handles malformed JSON and non-actionable events", async () => {
    const { app } = setupHarness();

    const invalidSigMalformedRes = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", "sha256=" + "0".repeat(64))
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-GitHub-Event", "pull_request")
      .send("{not valid json");
    expect(invalidSigMalformedRes.status).toBe(401);

    const malformedBody = "{not valid json";
    const validSigMalformedRes = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", signPayload(malformedBody))
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-GitHub-Event", "pull_request")
      .send(malformedBody);
    expect(validSigMalformedRes.status).toBe(400);

    const pingBody = JSON.stringify({ zen: "Keep it logically awesome." });
    const pingRes = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", signPayload(pingBody))
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-GitHub-Event", "ping")
      .send(pingBody);
    expect(pingRes.status).toBe(200);
    expect(pingRes.body.status).toBe("ignored");

    const passingCheckBody = JSON.stringify({
      action: "completed",
      check_run: { id: 9, conclusion: "success", head_sha: "abc" },
      repository: {
        name: "demo-repo",
        full_name: "acme/demo-repo",
        owner: { login: "acme" },
      },
    });
    const ignoredCheckRes = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", signPayload(passingCheckBody))
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-GitHub-Event", "check_run")
      .send(passingCheckBody);
    expect(ignoredCheckRes.status).toBe(200);
    expect(ignoredCheckRes.body.status).toBe("ignored");
  });

  it("deduplicates concurrent identical X-GitHub-Delivery requests and runs worker once", async () => {
    const { env, app, queue, metrics, githubClient, processor } = setupHarness();
    const runSpy = vi.fn(processor);
    queue.startWorker(runSpy, env.WORKER_CONCURRENCY, () => {
      metrics.agentRunsTotal.inc({ outcome: "dlq" });
    });

    const deliveryId = randomUUID();
    const body = buildPullRequestPayload(77);
    const sig = signPayload(body);

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post("/webhooks/github")
          .set("Content-Type", "application/json")
          .set("X-Hub-Signature-256", sig)
          .set("X-GitHub-Delivery", deliveryId)
          .set("X-GitHub-Event", "pull_request")
          .send(body),
      ),
    );

    const accepted = responses.filter((r) => r.status === 202);
    const duplicates = responses.filter((r) => r.status === 200);
    expect(accepted).toHaveLength(1);
    expect(duplicates).toHaveLength(4);
    for (const dup of duplicates) {
      expect(dup.body.status).toBe("duplicate");
    }

    const completedJob = await waitForJob(queue, (jobs) =>
      jobs.find(
        (j) => j.deliveryId === deliveryId && j.status === "completed",
      ),
    );
    expect(completedJob.outcome).toBe("success");
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(githubClient.postedComments).toHaveLength(1);
    expect(githubClient.postedComments[0]?.prNumber).toBe(77);
  });

  it("returns 503 during Redis outage and releases dedup key if enqueue fails", async () => {
    let redisDown = true;
    const outageHarness = setupHarness({
      simulateRedisDown: () => redisDown,
    });

    const readyDownRes = await request(outageHarness.app).get("/ready");
    expect(readyDownRes.status).toBe(503);

    const body = buildPullRequestPayload(88);
    const sig = signPayload(body);
    const deliveryId = randomUUID();

    const webhookDownRes = await request(outageHarness.app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", sig)
      .set("X-GitHub-Delivery", deliveryId)
      .set("X-GitHub-Event", "pull_request")
      .send(body);
    expect(webhookDownRes.status).toBe(503);

    redisDown = false;
    const readyUpRes = await request(outageHarness.app).get("/ready");
    expect(readyUpRes.status).toBe(200);

    const webhookRecoveredRes = await request(outageHarness.app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", sig)
      .set("X-GitHub-Delivery", deliveryId)
      .set("X-GitHub-Event", "pull_request")
      .send(body);
    expect(webhookRecoveredRes.status).toBe(202);

    // Compensating releaseDedup test when enqueue fails after acquireDedup.
    const enqueueFailHarness = setupHarness({ failEnqueueOnce: true });
    const retryBody = buildPullRequestPayload(89);
    const retrySig = signPayload(retryBody);
    const retryDeliveryId = randomUUID();

    const firstAttempt = await request(enqueueFailHarness.app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", retrySig)
      .set("X-GitHub-Delivery", retryDeliveryId)
      .set("X-GitHub-Event", "pull_request")
      .send(retryBody);
    expect(firstAttempt.status).toBe(503);

    const secondAttempt = await request(enqueueFailHarness.app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", retrySig)
      .set("X-GitHub-Delivery", retryDeliveryId)
      .set("X-GitHub-Event", "pull_request")
      .send(retryBody);
    expect(secondAttempt.status).toBe(202);
  });

  it("handles 3x retry to DLQ, admin RBAC, atomic replay preserving traceId, health, and low-cardinality metrics", async () => {
    const { env, app, queue, metrics, githubClient, processor } = setupHarness();
    let shouldFailFetch = true;
    const originalFetchLogs = githubClient.fetchCheckLogs.bind(githubClient);
    githubClient.fetchCheckLogs = async (repo, checkRunId, headSha) => {
      if (shouldFailFetch) {
        throw new Error("Transient GitHub 502");
      }
      return originalFetchLogs(repo, checkRunId, headSha);
    };

    queue.startWorker(processor, env.WORKER_CONCURRENCY, () => {
      metrics.agentRunsTotal.inc({ outcome: "dlq" });
    });

    const viewerToken = await signAdminJwt("viewer");
    const adminToken = await signAdminJwt("admin");

    expect((await request(app).get("/admin/jobs")).status).toBe(401);
    expect(
      (
        await request(app)
          .get("/admin/jobs")
          .set("Authorization", `Bearer ${viewerToken}`)
      ).status,
    ).toBe(403);

    const deliveryId = randomUUID();
    const originalTraceId = "trace-dlq-replay-001";
    const body = buildPullRequestPayload(55);
    const acceptRes = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Trace-Id", originalTraceId)
      .set("X-Hub-Signature-256", signPayload(body))
      .set("X-GitHub-Delivery", deliveryId)
      .set("X-GitHub-Event", "pull_request")
      .send(body);

    expect(acceptRes.status).toBe(202);
    expect(acceptRes.body.traceId).toBe(originalTraceId);

    const failedJob = await waitForJob(queue, (jobs) =>
      jobs.find((j) => j.deliveryId === deliveryId && j.status === "failed"),
    );
    expect(failedJob.attemptsMade).toBe(3);
    expect(failedJob.outcome).toBe("dlq");

    const adminFailedRes = await request(app)
      .get("/admin/jobs?status=failed")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(adminFailedRes.status).toBe(200);
    expect(
      adminFailedRes.body.jobs.some((j: { id: string }) => j.id === failedJob.id),
    ).toBe(true);

    const missingReplayRes = await request(app)
      .post("/admin/jobs/nonexistent-job-id/replay")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(missingReplayRes.status).toBe(404);

    // Recover GitHub client before replay and fire two concurrent replays.
    shouldFailFetch = false;
    const [replayA, replayB] = await Promise.all([
      request(app)
        .post(`/admin/jobs/${failedJob.id}/replay`)
        .set("Authorization", `Bearer ${adminToken}`),
      request(app)
        .post(`/admin/jobs/${failedJob.id}/replay`)
        .set("Authorization", `Bearer ${adminToken}`),
    ]);

    const replayStatuses = [replayA.status, replayB.status].sort();
    expect(replayStatuses[0]).toBe(202);
    expect([404, 409]).toContain(replayStatuses[1]);

    const winnerReplay = replayA.status === 202 ? replayA : replayB;
    expect(winnerReplay.body.traceId).toBe(originalTraceId);
    expect(winnerReplay.body.replayedFromJobId).toBe(failedJob.id);

    const replayedCompleted = await waitForJob(queue, (jobs) =>
      jobs.find(
        (j) =>
          j.id === winnerReplay.body.jobId &&
          j.status === ("completed" satisfies JobStatus),
      ),
    );
    expect(replayedCompleted.traceId).toBe(originalTraceId);
    expect(replayedCompleted.outcome).toBe("success");

    // Replaying a completed or removed job must not succeed.
    const repeatReplay = await request(app)
      .post(`/admin/jobs/${replayedCompleted.id}/replay`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(repeatReplay.status).toBe(409);

    const healthRes = await request(app).get("/health");
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe("ok");

    const metricsRes = await request(app).get("/metrics");
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.text).toContain("agentwatch_webhook_requests_total");
    expect(metricsRes.text).toContain("agentwatch_queue_depth");
    expect(metricsRes.text).toContain('agentwatch_agent_runs_total{outcome="dlq"} 1');
    expect(metricsRes.text).toContain(
      'agentwatch_agent_runs_total{outcome="success"} 1',
    );
    expect(metricsRes.text).not.toContain("trace_id=");
    expect(metricsRes.text).not.toContain("delivery_id=");
  });

  it("drains cleanly on queue.close() without dangling retry timers", async () => {
    const env = loadEnv({
      NODE_ENV: "test",
      REDIS_MODE: process.env.REDIS_URL ? "redis" : "memory",
      REDIS_URL: process.env.REDIS_URL,
      GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
      JWT_SECRET,
      QUEUE_NAME: `agentwatch-close-${randomUUID()}`,
      QUEUE_MAX_ATTEMPTS: "3",
      QUEUE_BACKOFF_MS: "5000",
      LOG_LEVEL: "silent",
      LOG_ASYNC: "false",
    });
    const queue = createQueueBackend(env);
    let attempts = 0;

    queue.startWorker(async () => {
      attempts += 1;
      throw new Error("Force retry backoff");
    }, 1);

    await queue.enqueue({
      traceId: randomUUID(),
      deliveryId: randomUUID(),
      eventName: "pull_request",
      action: "opened",
      repository: { owner: "acme", name: "repo", fullName: "acme/repo" },
      prNumber: 1,
      receivedAt: new Date().toISOString(),
    });

    const deadline = Date.now() + 2_000;
    while (attempts < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(attempts).toBe(1);

    const closeStart = Date.now();
    await queue.close();
    expect(Date.now() - closeStart).toBeLessThan(1_000);
    expect(attempts).toBe(1);
  });
});
