import { createHmac, randomUUID } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { SignJWT } from "jose";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, startApiServer } from "../../src/api/server.js";
import { loadEnv, type AppEnv } from "../../src/config/env.js";
import { createLogger } from "../../src/observability/logger.js";
import { createMetrics } from "../../src/observability/metrics.js";
import {
  WebhookJobPayloadSchema,
  type WebhookJobPayload,
} from "../../src/shared/types.js";
import {
  createLlmClient,
  runDiagnosticHarness,
  type LlmClient,
} from "../../src/worker/harness/agentLoop.js";
import {
  GitHubRateLimitError,
  LiveGitHubClient,
  MockGitHubClient,
} from "../../src/worker/harness/githubClient.js";
import { DiagnosticReportSchema } from "../../src/worker/harness/schemas.js";
import {
  executeReadOnlyTool,
  stripUnwantedDiffSections,
  validateToolPath,
} from "../../src/worker/harness/tools.js";
import { startWorkerProcess } from "../../src/worker/main.js";
import { createJobProcessor } from "../../src/worker/processor.js";
import {
  createQueueBackend,
  QueueUnavailableError,
  type QueueBackend,
} from "../../src/worker/queue.js";

const WEBHOOK_SECRET = "challenger-webhook-secret-16chars";
const JWT_SECRET = "challenger-jwt-secret-16chars";

function signRaw(body: Buffer | string, secret = WEBHOOK_SECRET): string {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  return `sha256=${createHmac("sha256", secret).update(buf).digest("hex")}`;
}

async function signAdminJwt(role = "admin"): Promise<string> {
  const key = new TextEncoder().encode(JWT_SECRET);
  return new SignJWT({ sub: "challenger", role })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("5m")
    .sign(key);
}

function createTestEnv(overrides?: Record<string, string | undefined>): AppEnv {
  return loadEnv({
    NODE_ENV: "test",
    REDIS_MODE: "memory",
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    JWT_SECRET,
    GITHUB_MODE: "mock",
    ANTHROPIC_MODE: "mock",
    QUEUE_NAME: `challenger-${randomUUID()}`,
    QUEUE_MAX_ATTEMPTS: "2",
    QUEUE_BACKOFF_MS: "2000",
    WORKER_CONCURRENCY: "8",
    LOG_LEVEL: "silent",
    LOG_ASYNC: "false",
    ...overrides,
  });
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function rawHttpRequest(opts: {
  port: number;
  method?: string;
  reqPath?: string;
  headers?: http.OutgoingHttpHeaders;
  body?: Buffer | string;
}): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "POST",
        path: opts.reqPath ?? "/webhooks/github",
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

describe("Challenger adversarial & boundary regressions", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  it("enforces >1mb payload 413, empty/non-JSON body ordering, X-Trace-Id sanitization, duplicate signature rejection, and UTF-8 HMAC", async () => {
    const env = createTestEnv();
    const logger = createLogger(env);
    const metrics = createMetrics();
    const queue = createQueueBackend(env);
    cleanups.push(() => queue.close());

    const app = createApp({ env, queue, logger, metrics });
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    // >1mb payload returns 413 JSON { error, traceId }
    const bigPayload = Buffer.alloc(1024 * 1024 + 512, "a");
    const bigRes = await rawHttpRequest({
      port,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(bigPayload.length),
        "X-Hub-Signature-256": signRaw(bigPayload),
        "X-GitHub-Delivery": randomUUID(),
        "X-GitHub-Event": "pull_request",
      },
      body: bigPayload,
    });
    expect(bigRes.status).toBe(413);
    const bigJson = JSON.parse(bigRes.text) as { error: string; traceId: string };
    expect(bigJson.error).toBe("Payload too large");
    expect(bigJson.traceId).toMatch(/^[a-f0-9-]{36}$/);

    // Empty body with valid signature -> 400; with invalid signature -> 401
    const emptyValidRes = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", signRaw(Buffer.alloc(0)))
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-GitHub-Event", "pull_request")
      .send("");
    expect(emptyValidRes.status).toBe(400);

    const emptyInvalidRes = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", `sha256=${"0".repeat(64)}`)
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-GitHub-Event", "pull_request")
      .send("");
    expect(emptyInvalidRes.status).toBe(401);

    // Non-JSON text/plain: valid sig -> 400 after sig check; invalid sig -> 401
    const plainBody = "plain text payload";
    const plainValidRes = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "text/plain")
      .set("X-Hub-Signature-256", signRaw(plainBody))
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-GitHub-Event", "pull_request")
      .send(plainBody);
    expect(plainValidRes.status).toBe(400);

    const plainInvalidRes = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "text/plain")
      .set("X-Hub-Signature-256", `sha256=${"f".repeat(64)}`)
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-GitHub-Event", "pull_request")
      .send(plainBody);
    expect(plainInvalidRes.status).toBe(401);

    // X-Trace-Id sanitization
    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const oversizedTraceRes = await request(app)
      .get("/health")
      .set("X-Trace-Id", "a".repeat(65));
    expect(oversizedTraceRes.headers["x-trace-id"]).toMatch(uuidRegex);

    const traversalTraceRes = await request(app)
      .get("/health")
      .set("X-Trace-Id", "../etc/passwd");
    expect(traversalTraceRes.headers["x-trace-id"]).toMatch(uuidRegex);

    const exact64Trace = "a".repeat(64);
    const validTraceRes = await request(app)
      .get("/health")
      .set("X-Trace-Id", exact64Trace);
    expect(validTraceRes.headers["x-trace-id"]).toBe(exact64Trace);

    // Duplicate X-Hub-Signature-256 headers passed over HTTP -> 401
    const simplePayload = JSON.stringify({
      action: "opened",
      repository: { full_name: "acme/repo" },
    });
    const sig = signRaw(simplePayload);
    const dupSigRes = await rawHttpRequest({
      port,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(simplePayload)),
        "X-Hub-Signature-256": [sig, sig],
        "X-GitHub-Delivery": randomUUID(),
        "X-GitHub-Event": "pull_request",
      },
      body: simplePayload,
    });
    expect(dupSigRes.status).toBe(401);

    // Multi-byte UTF-8 ("é🚀") raw-byte HMAC verification
    const unicodePayload = JSON.stringify({
      action: "opened",
      number: 7,
      pull_request: { number: 7, title: "é🚀", head: { sha: "abc" } },
      repository: { name: "repo", full_name: "acme/repo", owner: { login: "acme" } },
    });
    const utf8Buf = Buffer.from(unicodePayload, "utf8");
    const latin1Sig = signRaw(Buffer.from(unicodePayload, "latin1"));

    const utf8OkRes = await rawHttpRequest({
      port,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(utf8Buf.length),
        "X-Hub-Signature-256": signRaw(utf8Buf),
        "X-GitHub-Delivery": randomUUID(),
        "X-GitHub-Event": "pull_request",
      },
      body: utf8Buf,
    });
    expect(utf8OkRes.status).toBe(202);

    const latin1BadRes = await rawHttpRequest({
      port,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(utf8Buf.length),
        "X-Hub-Signature-256": latin1Sig,
        "X-GitHub-Delivery": randomUUID(),
        "X-GitHub-Event": "pull_request",
      },
      body: utf8Buf,
    });
    expect(latin1BadRes.status).toBe(401);
  });

  it("validates admin query parameters and rejects replay for waiting/active/delayed/completed/missing jobs", async () => {
    const env = createTestEnv();
    const logger = createLogger(env);
    const metrics = createMetrics();
    const queue = createQueueBackend(env);
    cleanups.push(() => queue.close());

    const app = createApp({ env, queue, logger, metrics });
    const adminToken = await signAdminJwt("admin");

    expect(
      (
        await request(app)
          .get("/admin/jobs?status=bogus")
          .set("Authorization", `Bearer ${adminToken}`)
      ).status,
    ).toBe(400);

    expect(
      (
        await request(app)
          .get("/admin/jobs?status=waiting&status=failed")
          .set("Authorization", `Bearer ${adminToken}`)
      ).status,
    ).toBe(400);

    expect(
      (
        await request(app)
          .get("/admin/jobs?limit=abc")
          .set("Authorization", `Bearer ${adminToken}`)
      ).status,
    ).toBe(400);

    // Enqueue two waiting jobs before starting worker
    const { jobId: waitingId } = await queue.enqueue({
      traceId: randomUUID(),
      deliveryId: "wait-1",
      eventName: "pull_request",
      action: "opened",
      repository: { owner: "acme", name: "repo", fullName: "acme/repo" },
      receivedAt: new Date().toISOString(),
    });
    await queue.enqueue({
      traceId: randomUUID(),
      deliveryId: "wait-2",
      eventName: "pull_request",
      action: "opened",
      repository: { owner: "acme", name: "repo", fullName: "acme/repo" },
      receivedAt: new Date().toISOString(),
    });

    const limitZeroRes = await request(app)
      .get("/admin/jobs?limit=0")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(limitZeroRes.status).toBe(200);
    expect(limitZeroRes.body.jobs).toHaveLength(1);

    const limit999Res = await request(app)
      .get("/admin/jobs?limit=999")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(limit999Res.status).toBe(200);
    expect(limit999Res.body.jobs).toHaveLength(2);

    const replayWaiting = await request(app)
      .post(`/admin/jobs/${waitingId}/replay`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(replayWaiting.status).toBe(409);
    expect(replayWaiting.body.status).toBe("waiting");

    const replayMissing = await request(app)
      .post("/admin/jobs/missing-id/replay")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(replayMissing.status).toBe(404);

    // Test active and delayed replay rejections
    let releaseActive: (() => void) | undefined;
    const activeStarted = new Promise<string>((resolve) => {
      queue.startWorker(async (job) => {
        if (job.data.deliveryId === "active-1") {
          resolve(job.id);
          await new Promise<void>((r) => {
            releaseActive = r;
          });
          return {
            outcome: "success",
            report: {
              root_cause_category: "unknown",
              summary: "Completed active job cleanly.",
              suspected_files: [],
              suggested_fix_steps: ["None"],
              confidence: 0.5,
            },
            stepsUsed: 1,
            durationMs: 5,
          };
        }
        throw new Error("Trigger delayed retry");
      }, 4);
    });

    const { jobId: activeId } = await queue.enqueue({
      traceId: randomUUID(),
      deliveryId: "active-1",
      eventName: "pull_request",
      action: "opened",
      repository: { owner: "acme", name: "repo", fullName: "acme/repo" },
      receivedAt: new Date().toISOString(),
    });
    await activeStarted;

    const replayActive = await request(app)
      .post(`/admin/jobs/${activeId}/replay`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(replayActive.status).toBe(409);
    expect(replayActive.body.status).toBe("active");
    releaseActive?.();

    // wait-1 fails on attempt 1 and transitions to delayed
    const deadline = Date.now() + 2000;
    let delayedStatus: string | undefined;
    while (Date.now() < deadline) {
      const rec = await queue.getJob(waitingId);
      if (rec?.status === "delayed") {
        delayedStatus = rec.status;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(delayedStatus).toBe("delayed");

    const replayDelayed = await request(app)
      .post(`/admin/jobs/${waitingId}/replay`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(replayDelayed.status).toBe(409);
    expect(replayDelayed.body.status).toBe("delayed");
  });

  it("blocks adversarial tool paths, strips nested lockfiles/GIT binary patches, handles multi-tool turns and maxSteps=1", async () => {
    const allowed = ["src/a.ts"];
    for (const badPath of [
      "%2e%2e%2fsecret.ts",
      "src\\a.ts",
      "src/a.ts\0.txt",
      "src/`id`.ts",
      "$(cat /etc/passwd)",
    ]) {
      expect(validateToolPath(badPath, allowed).ok).toBe(false);
      expect(validateToolPath(badPath, []).ok).toBe(false);
    }

    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "+export const a = 1;",
      "diff --git a/apps/web/package-lock.json b/apps/web/package-lock.json",
      "+lockfile noise",
      "diff --git a/assets/blob.bin b/assets/blob.bin",
      "GIT binary patch",
      "literal 4",
    ].join("\n");
    const stripped = stripUnwantedDiffSections(diff);
    expect(stripped).toContain("src/a.ts");
    expect(stripped).not.toContain("package-lock.json");
    expect(stripped).not.toContain("GIT binary patch");

    const gh = new MockGitHubClient();
    const ctx = {
      repoFullName: "acme/repo",
      changedFiles: ["src/math.ts"],
      logs: "FAIL tests/math.test.ts",
      githubClient: gh,
    };

    const negLines = await executeReadOnlyTool(
      "get_file_snippet",
      { path: "src/math.ts", start_line: -1, end_line: 5 },
      ctx,
    );
    expect(negLines.isError).toBe(true);

    const invertedLines = await executeReadOnlyTool(
      "get_file_snippet",
      { path: "src/math.ts", start_line: 5, end_line: 2 },
      ctx,
    );
    expect(invertedLines.isError).toBe(false);
    expect(invertedLines.content.startsWith("5: ")).toBe(true);

    const logger = createLogger({ LOG_LEVEL: "silent", LOG_ASYNC: false });
    const baseInput: WebhookJobPayload = {
      traceId: randomUUID(),
      deliveryId: "d-harness",
      eventName: "pull_request",
      action: "opened",
      repository: { owner: "acme", name: "repo", fullName: "acme/repo" },
      prNumber: 1,
      receivedAt: new Date().toISOString(),
    };

    let calls = 0;
    const multiToolLlm: LlmClient = {
      async createMessage(params) {
        calls += 1;
        if (calls === 1) {
          return {
            stop_reason: "tool_use",
            content: [
              { type: "tool_use", id: "t1", name: "list_changed_files", input: {} },
              {
                type: "tool_use",
                id: "t2",
                name: "get_file_snippet",
                input: { path: "src/math.ts", start_line: 1, end_line: 4 },
              },
              {
                type: "tool_use",
                id: "t3",
                name: "get_file_snippet",
                input: { path: "../etc/passwd", start_line: 1, end_line: 4 },
              },
            ],
          };
        }
        const last = params.messages[params.messages.length - 1];
        expect(Array.isArray(last?.content)).toBe(true);
        if (Array.isArray(last?.content)) {
          expect(last.content).toHaveLength(3);
          expect(last.content[2]).toMatchObject({
            type: "tool_result",
            tool_use_id: "t3",
            is_error: true,
          });
        }
        return {
          stop_reason: "end_turn",
          content: [
            {
              type: "text",
              text: JSON.stringify({
                root_cause_category: "test_failure",
                summary: "Multi-tool turn verified divide zero guard bug.",
                suspected_files: ["src/math.ts"],
                suggested_fix_steps: ["Throw an Error when b === 0"],
                confidence: 0.9,
              }),
            },
          ],
        };
      },
    };

    const multiRes = await runDiagnosticHarness(baseInput, {
      githubClient: gh,
      llmClient: multiToolLlm,
      maxSteps: 5,
      timeoutMs: 5_000,
      maxOutputTokens: 1_500,
      logger,
    });
    expect(multiRes.outcome).toBe("success");
    expect(multiRes.stepsUsed).toBe(2);
    expect(DiagnosticReportSchema.safeParse(multiRes.report).success).toBe(true);

    const maxOneRes = await runDiagnosticHarness(baseInput, {
      githubClient: gh,
      llmClient: {
        async createMessage() {
          return {
            stop_reason: "tool_use",
            content: [
              { type: "tool_use", id: "t1", name: "list_changed_files", input: {} },
            ],
          };
        },
      },
      maxSteps: 1,
      timeoutMs: 5_000,
      maxOutputTokens: 1_500,
      logger,
    });
    expect(maxOneRes.outcome).toBe("fallback");
    expect(maxOneRes.stepsUsed).toBe(1);
    expect(maxOneRes.fallbackReason).toBe("max_steps_exhausted");
  });

  it("handles 100-request concurrency burst (10% duplicates) and startApiServer/startWorkerProcess lifecycle", async () => {
    const env = createTestEnv();
    const logger = createLogger(env);
    const metrics = createMetrics();
    const queue = createQueueBackend(env);
    cleanups.push(() => queue.close());

    const gh = new MockGitHubClient();
    const llm = createLlmClient(env);
    const processor = createJobProcessor({
      env,
      githubClient: gh,
      llmClient: llm,
      logger,
      metrics,
    });
    queue.startWorker(processor, 8);

    const app = createApp({ env, queue, logger, metrics });
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const uniqueIds = Array.from({ length: 90 }, () => randomUUID());
    const deliveryIds = [...uniqueIds, ...uniqueIds.slice(0, 10)];
    const payloadBuf = Buffer.from(
      JSON.stringify({
        action: "opened",
        number: 11,
        pull_request: { number: 11, head: { sha: "abc" } },
        repository: { name: "repo", full_name: "acme/repo", owner: { login: "acme" } },
      }),
      "utf8",
    );
    const sig = signRaw(payloadBuf);

    const responses = await Promise.all(
      deliveryIds.map((dId) =>
        rawHttpRequest({
          port,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(payloadBuf.length),
            "X-Hub-Signature-256": sig,
            "X-GitHub-Delivery": dId,
            "X-GitHub-Event": "pull_request",
          },
          body: payloadBuf,
        }),
      ),
    );

    expect(responses.filter((r) => r.status === 202)).toHaveLength(90);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(10);

    const deadline = Date.now() + 10_000;
    let completed = 0;
    while (Date.now() < deadline) {
      const counts = await queue.getQueueCounts();
      completed = counts.completed;
      if (completed === 90) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(completed).toBe(90);

    // Real entrypoint lifecycle on ephemeral ports
    const apiPort = await getFreePort();
    const workerPort = await getFreePort();

    const apiInst = await startApiServer(
      createTestEnv({ NODE_ENV: "development", PORT: String(apiPort), LOG_LEVEL: "silent" }),
    );
    cleanups.push(() => apiInst.close());

    const workerInst = await startWorkerProcess(
      createTestEnv({
        NODE_ENV: "development",
        WORKER_METRICS_PORT: String(workerPort),
        LOG_LEVEL: "silent",
      }),
    );
    cleanups.push(() => workerInst.close());

    const apiReady = await rawHttpRequest({
      port: apiPort,
      method: "GET",
      reqPath: "/ready",
    });
    expect(apiReady.status).toBe(200);

    const apiMetrics = await rawHttpRequest({
      port: apiPort,
      method: "GET",
      reqPath: "/metrics",
    });
    expect(apiMetrics.status).toBe(200);
    expect(apiMetrics.text).toContain("agentwatch_queue_depth");

    const workerHealth = await rawHttpRequest({
      port: workerPort,
      method: "GET",
      reqPath: "/health",
    });
    expect(workerHealth.status).toBe(200);
    expect(JSON.parse(workerHealth.text)).toMatchObject({
      status: "ok",
      service: "agent-worker",
    });

    const workerMetrics = await rawHttpRequest({
      port: workerPort,
      method: "GET",
      reqPath: "/metrics",
    });
    expect(workerMetrics.status).toBe(200);
  });

  it("extracts checkRunId only for check_run (not check_suite/workflow_run), routes LiveGitHubClient via headSha, and rejects traversal repository.full_name", async () => {
    const env = createTestEnv();
    const logger = createLogger(env);
    const metrics = createMetrics();
    const baseQueue = createQueueBackend(env);
    cleanups.push(() => baseQueue.close());

    const enqueuedPayloads: WebhookJobPayload[] = [];
    const queue: typeof baseQueue = {
      ping: () => baseQueue.ping(),
      acquireDedup: (id, ttl) => baseQueue.acquireDedup(id, ttl),
      releaseDedup: (id) => baseQueue.releaseDedup(id),
      enqueue: async (payload) => {
        enqueuedPayloads.push(payload);
        return baseQueue.enqueue(payload);
      },
      listJobs: (f) => baseQueue.listJobs(f),
      getJob: (id) => baseQueue.getJob(id),
      replayJob: (id) => baseQueue.replayJob(id),
      getQueueCounts: () => baseQueue.getQueueCounts(),
      startWorker: (h, c, onFail) => baseQueue.startWorker(h, c, onFail),
      close: () => baseQueue.close(),
    };

    const app = createApp({ env, queue, logger, metrics });

    const suitePayload = JSON.stringify({
      action: "completed",
      check_suite: {
        id: 9001,
        conclusion: "failure",
        head_sha: "sha-suite-001",
      },
      repository: {
        name: "repo",
        full_name: "acme/repo",
        owner: { login: "acme" },
      },
    });
    const suiteRes = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", signRaw(suitePayload))
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-GitHub-Event", "check_suite")
      .send(suitePayload);
    expect(suiteRes.status).toBe(202);

    const workflowPayload = JSON.stringify({
      action: "completed",
      workflow_run: {
        id: 9002,
        conclusion: "timed_out",
        head_sha: "sha-workflow-002",
      },
      repository: {
        name: "repo",
        full_name: "acme/repo",
        owner: { login: "acme" },
      },
    });
    const workflowRes = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", signRaw(workflowPayload))
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-GitHub-Event", "workflow_run")
      .send(workflowPayload);
    expect(workflowRes.status).toBe(202);

    expect(enqueuedPayloads).toHaveLength(2);
    expect(enqueuedPayloads[0]?.checkRunId).toBeUndefined();
    expect(enqueuedPayloads[0]?.headSha).toBe("sha-suite-001");
    expect(enqueuedPayloads[1]?.checkRunId).toBeUndefined();
    expect(enqueuedPayloads[1]?.headSha).toBe("sha-workflow-002");

    // Verify LiveGitHubClient routes via /commits/<headSha>/check-runs rather than /check-runs/<id>
    const requestedUrls: string[] = [];
    const mockGhServer = http.createServer((req, res) => {
      requestedUrls.push(req.url ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          check_runs: [
            {
              id: 555,
              name: "ci",
              conclusion: "failure",
              output: { title: "Test failed", summary: "1 failure" },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) =>
      mockGhServer.listen(0, "127.0.0.1", () => resolve()),
    );
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          mockGhServer.close(() => resolve());
        }),
    );
    const ghAddr = mockGhServer.address();
    const ghPort = typeof ghAddr === "object" && ghAddr ? ghAddr.port : 0;
    const liveGh = new LiveGitHubClient(
      "ghp_test_token",
      `http://127.0.0.1:${ghPort}`,
    );

    const logsText = await liveGh.fetchCheckLogs(
      "acme/repo",
      enqueuedPayloads[0]?.checkRunId,
      enqueuedPayloads[0]?.headSha,
    );
    expect(logsText).toContain("Test failed");
    expect(requestedUrls).toEqual([
      "/repos/acme/repo/commits/sha-suite-001/check-runs?per_page=20",
    ]);

    // Reject path-traversal and malformed repository.full_name payloads with 400
    for (const badFullName of [
      "../../admin",
      "../evil/repo",
      "acme/..",
      "acme/repo/extra",
    ]) {
      const badRepoPayload = JSON.stringify({
        action: "opened",
        number: 1,
        pull_request: { number: 1, head: { sha: "abc" } },
        repository: { full_name: badFullName },
      });
      const badRes = await request(app)
        .post("/webhooks/github")
        .set("Content-Type", "application/json")
        .set("X-Hub-Signature-256", signRaw(badRepoPayload))
        .set("X-GitHub-Delivery", randomUUID())
        .set("X-GitHub-Event", "pull_request")
        .send(badRepoPayload);
      expect(badRes.status).toBe(400);
      expect(badRes.body.error).toBe("Invalid GitHub webhook payload");
    }
    expect(enqueuedPayloads).toHaveLength(2);
  });

  it("WebhookJobPayloadSchema.safeParse accepts custom X-Trace-Id values matching traceContext", () => {
    const validCustom = WebhookJobPayloadSchema.safeParse({
      traceId: "trace-custom_01",
      deliveryId: "deliv-1",
      eventName: "pull_request",
      action: "opened",
      repository: { owner: "acme", name: "repo", fullName: "acme/repo" },
      prNumber: 42,
      receivedAt: new Date().toISOString(),
    });
    expect(validCustom.success).toBe(true);

    const invalidTrace = WebhookJobPayloadSchema.safeParse({
      traceId: "../bad-trace",
      deliveryId: "deliv-1",
      eventName: "pull_request",
      repository: { owner: "acme", name: "repo", fullName: "acme/repo" },
      receivedAt: new Date().toISOString(),
    });
    expect(invalidTrace.success).toBe(false);
  });

  it("RedisQueueBackend fails fast on unreachable closed TCP port and closes promptly without hanging", async () => {
    const closedPort = await getFreePort();
    const redisEnv = loadEnv({
      NODE_ENV: "test",
      REDIS_MODE: "redis",
      REDIS_URL: `redis://127.0.0.1:${closedPort}`,
      GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
      JWT_SECRET,
      QUEUE_NAME: `unreachable-${randomUUID()}`,
      LOG_LEVEL: "silent",
      LOG_ASYNC: "false",
    });

    const redisQueue = createQueueBackend(redisEnv);
    cleanups.push(() => redisQueue.close());

    expect(await redisQueue.ping()).toBe(false);

    await expect(
      redisQueue.enqueue({
        traceId: "trace-unreachable-1",
        deliveryId: randomUUID(),
        eventName: "pull_request",
        action: "opened",
        repository: { owner: "acme", name: "repo", fullName: "acme/repo" },
        receivedAt: new Date().toISOString(),
      }),
    ).rejects.toBeInstanceOf(QueueUnavailableError);

    redisQueue.startWorker(async () => {
      throw new Error("Should never execute without Redis");
    }, 1);

    const closeStart = Date.now();
    await redisQueue.close();
    expect(Date.now() - closeStart).toBeLessThan(3_000);
  });

  it("InMemoryQueueBackend prunes completed jobs above 1000 while preserving failed DLQ jobs and sweeping expired dedup keys", async () => {
    const env = createTestEnv({
      QUEUE_MAX_ATTEMPTS: "1",
      WORKER_CONCURRENCY: "25",
    });
    const queue = createQueueBackend(env);
    cleanups.push(() => queue.close());

    queue.startWorker(async (job) => {
      if (job.data.deliveryId.startsWith("fail-")) {
        throw new Error("Intentional DLQ failure");
      }
      return {
        outcome: "success",
        report: {
          root_cause_category: "unknown",
          summary: "Completed mock diagnostic job cleanly.",
          suspected_files: [],
          suggested_fix_steps: ["None needed"],
          confidence: 0.8,
        },
        stepsUsed: 1,
        durationMs: 1,
      };
    }, 25);

    const failedIds: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const { jobId } = await queue.enqueue({
        traceId: `trace-fail-${i}`,
        deliveryId: `fail-${i}`,
        eventName: "pull_request",
        action: "opened",
        repository: { owner: "acme", name: "repo", fullName: "acme/repo" },
        receivedAt: new Date().toISOString(),
      });
      failedIds.push(jobId);
    }

    const completedIds: string[] = [];
    for (let i = 0; i < 1050; i += 1) {
      const { jobId } = await queue.enqueue({
        traceId: `trace-ok-${i}`,
        deliveryId: `ok-${i}`,
        eventName: "pull_request",
        action: "opened",
        repository: { owner: "acme", name: "repo", fullName: "acme/repo" },
        receivedAt: new Date().toISOString(),
      });
      completedIds.push(jobId);
    }

    const deadline = Date.now() + 10_000;
    let counts = await queue.getQueueCounts();
    while (Date.now() < deadline) {
      counts = await queue.getQueueCounts();
      if (
        counts.waiting === 0 &&
        counts.active === 0 &&
        counts.delayed === 0 &&
        counts.failed === 5 &&
        counts.completed === 1000
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(counts).toEqual({
      waiting: 0,
      active: 0,
      completed: 1000,
      failed: 5,
      delayed: 0,
    });

    // Oldest completed jobs were pruned, while all failed DLQ jobs remain intact
    const oldestCompleted = await queue.getJob(completedIds[0] ?? "");
    expect(oldestCompleted).toBeNull();
    for (const fId of failedIds) {
      const failedRec = await queue.getJob(fId);
      expect(failedRec?.status).toBe("failed");
    }

    // Expired dedup key sweep at threshold (1000): insert 1000 keys (size reaches
    // 1000 without triggering mid-loop sweep), let them expire, then trigger sweep.
    for (let i = 0; i < 1000; i += 1) {
      expect(await queue.acquireDedup(`exp-${i}`, 0.05)).toBe(true);
    }
    await new Promise((r) => setTimeout(r, 80));
    expect(await queue.acquireDedup("sweep-trigger", 60)).toBe(true);
    const dedupSize = (queue as unknown as { dedup: Map<string, number> }).dedup
      .size;
    expect(dedupSize).toBe(1);
  });

  it("avoids redundant queue.ping() on webhook hot path and enforces METRICS_TOKEN when configured", async () => {
    const env = createTestEnv({ METRICS_TOKEN: "metrics-secret-token-123" });
    const logger = createLogger(env);
    const metrics = createMetrics();
    const baseQueue = createQueueBackend(env);
    cleanups.push(() => baseQueue.close());

    let pingCalls = 0;
    const spyQueue: QueueBackend = {
      ping: () => {
        pingCalls += 1;
        return baseQueue.ping();
      },
      acquireDedup: (id, ttl) => baseQueue.acquireDedup(id, ttl),
      releaseDedup: (id) => baseQueue.releaseDedup(id),
      enqueue: (p) => baseQueue.enqueue(p),
      listJobs: (f) => baseQueue.listJobs(f),
      getJob: (id) => baseQueue.getJob(id),
      replayJob: (id) => baseQueue.replayJob(id),
      getQueueCounts: () => baseQueue.getQueueCounts(),
      startWorker: (h, c, cb) => baseQueue.startWorker(h, c, cb),
      close: () => baseQueue.close(),
    };

    const app = createApp({ env, queue: spyQueue, logger, metrics });

    const body = JSON.stringify({
      action: "opened",
      repository: { full_name: "acme/agentwatch" },
      pull_request: { number: 7, head: { sha: "abc1234" } },
    });
    const whRes = await request(app)
      .post("/webhooks/github")
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", signRaw(body))
      .set("X-GitHub-Event", "pull_request")
      .set("X-GitHub-Delivery", `no-ping-${randomUUID()}`)
      .send(body);
    expect(whRes.status).toBe(202);
    expect(pingCalls).toBe(0);

    const noAuthMetrics = await request(app).get("/metrics");
    expect(noAuthMetrics.status).toBe(401);

    const wrongAuthMetrics = await request(app)
      .get("/metrics")
      .set("Authorization", "Bearer wrong-token");
    expect(wrongAuthMetrics.status).toBe(401);

    const okMetrics = await request(app)
      .get("/metrics")
      .set("Authorization", "Bearer metrics-secret-token-123");
    expect(okMetrics.status).toBe(200);
    expect(okMetrics.text).toContain("agentwatch_webhook_requests_total");
  });

  it("LiveGitHubClient surfaces GitHubRateLimitError on 429 and enforces AbortSignal/timeout", async () => {
    const server = http.createServer((req, res) => {
      if (req.url?.includes("/pulls/429")) {
        res.writeHead(429, { "Retry-After": "42" });
        res.end("rate limited");
        return;
      }
      if (req.url?.includes("/pulls/999")) {
        // Never responds to verify per-request timeout / AbortSignal cancellation
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("[]");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    );

    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP server address");
    }
    const client = new LiveGitHubClient(
      "gh-test-token",
      `http://127.0.0.1:${addr.port}`,
      150,
    );

    let rateErr: unknown;
    try {
      await client.fetchPrDiff("acme/repo", 429);
    } catch (err) {
      rateErr = err;
    }
    expect(rateErr).toBeInstanceOf(GitHubRateLimitError);
    expect((rateErr as GitHubRateLimitError).status).toBe(429);
    expect((rateErr as GitHubRateLimitError).retryAfterSeconds).toBe(42);

    const startedAt = Date.now();
    await expect(client.fetchPrDiff("acme/repo", 999)).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(1500);
  });
});
