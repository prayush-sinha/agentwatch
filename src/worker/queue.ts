import { randomUUID } from "node:crypto";
import { Queue, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";
import type { AppEnv } from "../config/env.js";
import type {
  AgentOutcome,
  DiagnosticReport,
  JobRecord,
  JobStatus,
  WebhookJobPayload,
} from "../shared/types.js";

export interface QueueCounts {
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
}

export interface JobExecutionResult {
  outcome: AgentOutcome;
  report: DiagnosticReport;
  stepsUsed: number;
  durationMs: number;
}

export type JobHandler = (job: {
  id: string;
  data: WebhookJobPayload;
  attemptsMade: number;
  maxAttempts: number;
}) => Promise<JobExecutionResult>;

export class QueueUnavailableError extends Error {
  constructor(message = "Queue backend unavailable") {
    super(message);
    this.name = "QueueUnavailableError";
  }
}

export interface QueueBackend {
  ping(): Promise<boolean>;
  acquireDedup(deliveryId: string, ttlSeconds: number): Promise<boolean>;
  releaseDedup(deliveryId: string): Promise<void>;
  enqueue(payload: WebhookJobPayload): Promise<{ jobId: string }>;
  listJobs(filter?: {
    status?: JobStatus;
    limit?: number;
  }): Promise<{ jobs: JobRecord[]; counts: QueueCounts }>;
  getJob(jobId: string): Promise<JobRecord | null>;
  replayJob(jobId: string): Promise<
    | { ok: true; jobId: string; originalTraceId: string }
    | { ok: false; reason: "not_found" | "not_replayable"; currentStatus?: JobStatus }
  >;
  getQueueCounts(): Promise<QueueCounts>;
  startWorker(
    handler: JobHandler,
    concurrency: number,
    onFinalFailure?: (job: {
      id: string;
      data: WebhookJobPayload;
      attemptsMade: number;
      maxAttempts: number;
      failedReason: string;
    }) => void,
  ): void;
  close(): Promise<void>;
}

const ALL_STATUSES: JobStatus[] = [
  "waiting",
  "active",
  "completed",
  "failed",
  "delayed",
];

function mapBullStateToStatus(state: string): JobStatus {
  if (
    state === "active" ||
    state === "completed" ||
    state === "failed" ||
    state === "delayed"
  ) {
    return state;
  }
  return "waiting";
}

function toQueueUnavailableError(err: unknown): QueueUnavailableError {
  if (err instanceof QueueUnavailableError) return err;
  return new QueueUnavailableError(
    err instanceof Error ? err.message : "Queue backend unavailable",
  );
}

async function closeRedisClient(client: Redis): Promise<void> {
  if (client.status === "ready") {
    await client.quit().catch(() => client.disconnect());
    return;
  }
  client.disconnect();
}

const MAX_COMPLETED_JOBS = 1000;
const MAX_FAILED_JOBS = 1000;
const DEDUP_SWEEP_BATCH = 1000;
const REPLAY_MARKER_TTL_SECONDS = 86_400;

class RedisQueueBackend implements QueueBackend {
  private readonly commandRedis: Redis;
  private queue: Queue<WebhookJobPayload, JobExecutionResult> | null = null;
  private connectPromise: Promise<void> | null = null;
  private queuePromise: Promise<
    Queue<WebhookJobPayload, JobExecutionResult>
  > | null = null;
  private workerRedis: Redis | null = null;
  private worker: Worker<WebhookJobPayload, JobExecutionResult> | null = null;
  private closed = false;

  constructor(
    private readonly env: AppEnv,
    private readonly simulateRedisDown?: () => boolean,
  ) {
    this.commandRedis = new Redis(env.REDIS_URL, {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 1000,
      commandTimeout: 1000,
      lazyConnect: true,
      retryStrategy: () => null,
    });
    this.commandRedis.on("error", () => {});
  }

  private assertAvailable(): void {
    if (this.closed) {
      throw new QueueUnavailableError("Queue backend is closed");
    }
    if (this.simulateRedisDown?.()) {
      throw new QueueUnavailableError("Redis unavailable (simulated)");
    }
  }

  private async ensureConnected(): Promise<void> {
    this.assertAvailable();
    if (this.commandRedis.status === "ready") {
      return;
    }

    if (!this.connectPromise) {
      this.connectPromise = (async () => {
        const status = this.commandRedis.status;
        if (status === "ready") return;
        if (status === "wait" || status === "end") {
          await this.commandRedis.connect();
          return;
        }
        if (status === "connecting" || status === "connect") {
          await new Promise<void>((resolve, reject) => {
            const onReady = () => {
              cleanup();
              resolve();
            };
            const onClosed = () => {
              cleanup();
              reject(new QueueUnavailableError("Redis connection closed"));
            };
            const timer = setTimeout(() => {
              cleanup();
              reject(new QueueUnavailableError("Redis connect timeout"));
            }, 1000);
            const cleanup = () => {
              clearTimeout(timer);
              this.commandRedis.off("ready", onReady);
              this.commandRedis.off("close", onClosed);
              this.commandRedis.off("end", onClosed);
            };
            this.commandRedis.once("ready", onReady);
            this.commandRedis.once("close", onClosed);
            this.commandRedis.once("end", onClosed);
          });
          return;
        }
        throw new QueueUnavailableError(
          `Redis connection not ready (status: ${status})`,
        );
      })().finally(() => {
        this.connectPromise = null;
      });
    }

    await this.connectPromise;
    this.assertAvailable();
  }

  private async ensureQueue(): Promise<
    Queue<WebhookJobPayload, JobExecutionResult>
  > {
    await this.ensureConnected();

    if (this.queue) {
      try {
        await this.queue.waitUntilReady();
        return this.queue;
      } catch {
        const stale = this.queue;
        this.queue = null;
        await stale.close().catch(() => {});
      }
    }

    if (!this.queuePromise) {
      this.queuePromise = (async () => {
        const q = new Queue<WebhookJobPayload, JobExecutionResult>(
          this.env.QUEUE_NAME,
          {
            connection: this.commandRedis,
            defaultJobOptions: {
              attempts: this.env.QUEUE_MAX_ATTEMPTS,
              backoff: {
                type: "exponential",
                delay: this.env.QUEUE_BACKOFF_MS,
              },
              removeOnComplete: { count: MAX_COMPLETED_JOBS },
              removeOnFail: { count: MAX_FAILED_JOBS },
            },
          },
        );
        q.on("error", () => {});
        try {
          await q.waitUntilReady();
          if (this.closed) {
            await q.close().catch(() => {});
            throw new QueueUnavailableError("Queue backend is closed");
          }
          this.queue = q;
          return q;
        } catch (err) {
          await q.close().catch(() => {});
          throw err;
        }
      })().finally(() => {
        this.queuePromise = null;
      });
    }

    return this.queuePromise;
  }

  private toJobRecord(
    job: Job<WebhookJobPayload, JobExecutionResult>,
    status: JobStatus,
  ): JobRecord {
    const maxAttempts = job.opts.attempts ?? this.env.QUEUE_MAX_ATTEMPTS;
    const latencyMs =
      job.finishedOn !== undefined && job.processedOn !== undefined
        ? Math.max(0, job.finishedOn - job.processedOn)
        : job.returnvalue?.durationMs;
    const outcome: AgentOutcome | undefined =
      job.returnvalue?.outcome ??
      (status === "failed" && job.attemptsMade >= maxAttempts
        ? "dlq"
        : undefined);

    return {
      id: job.id ?? "",
      traceId: job.data.traceId,
      deliveryId: job.data.deliveryId,
      eventName: job.data.eventName,
      status,
      attemptsMade: job.attemptsMade,
      maxAttempts,
      latencyMs,
      outcome,
      report: job.returnvalue?.report,
      failedReason: job.failedReason || undefined,
      createdAt: new Date(job.timestamp || Date.now()).toISOString(),
      finishedAt: job.finishedOn
        ? new Date(job.finishedOn).toISOString()
        : undefined,
    };
  }

  async ping(): Promise<boolean> {
    if (this.closed || this.simulateRedisDown?.()) return false;
    try {
      await this.ensureConnected();
      const res = await this.commandRedis.ping();
      return res === "PONG";
    } catch {
      return false;
    }
  }

  async acquireDedup(deliveryId: string, ttlSeconds: number): Promise<boolean> {
    try {
      await this.ensureConnected();
      const res = await this.commandRedis.set(
        `dedup:${deliveryId}`,
        "1",
        "EX",
        ttlSeconds,
        "NX",
      );
      return res === "OK";
    } catch (err) {
      throw toQueueUnavailableError(err);
    }
  }

  async releaseDedup(deliveryId: string): Promise<void> {
    try {
      await this.ensureConnected();
      await this.commandRedis.del(`dedup:${deliveryId}`);
    } catch (err) {
      throw toQueueUnavailableError(err);
    }
  }

  async enqueue(payload: WebhookJobPayload): Promise<{ jobId: string }> {
    try {
      const queue = await this.ensureQueue();
      const job = await queue.add("webhook", payload);
      return { jobId: job.id ?? randomUUID() };
    } catch (err) {
      throw toQueueUnavailableError(err);
    }
  }

  async getQueueCounts(): Promise<QueueCounts> {
    try {
      const queue = await this.ensureQueue();
      const raw = await queue.getJobCounts(
        "waiting",
        "active",
        "completed",
        "failed",
        "delayed",
      );
      return {
        waiting: raw.waiting ?? 0,
        active: raw.active ?? 0,
        completed: raw.completed ?? 0,
        failed: raw.failed ?? 0,
        delayed: raw.delayed ?? 0,
      };
    } catch (err) {
      throw toQueueUnavailableError(err);
    }
  }

  async listJobs(filter?: {
    status?: JobStatus;
    limit?: number;
  }): Promise<{ jobs: JobRecord[]; counts: QueueCounts }> {
    try {
      const queue = await this.ensureQueue();
      const limit = Math.max(1, Math.min(200, filter?.limit ?? 50));
      const counts = await this.getQueueCounts();
      const targetStatuses = filter?.status ? [filter.status] : ALL_STATUSES;
      const records: JobRecord[] = [];

      for (const status of targetStatuses) {
        const jobs = await queue.getJobs([status], 0, limit - 1, false);
        for (const job of jobs) {
          records.push(this.toJobRecord(job, status));
        }
      }

      records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return { jobs: records.slice(0, limit), counts };
    } catch (err) {
      throw toQueueUnavailableError(err);
    }
  }

  async getJob(jobId: string): Promise<JobRecord | null> {
    try {
      const queue = await this.ensureQueue();
      const job = await queue.getJob(jobId);
      if (!job) return null;
      const state = await job.getState();
      return this.toJobRecord(job, mapBullStateToStatus(state));
    } catch (err) {
      throw toQueueUnavailableError(err);
    }
  }

  async replayJob(jobId: string): Promise<
    | { ok: true; jobId: string; originalTraceId: string }
    | { ok: false; reason: "not_found" | "not_replayable"; currentStatus?: JobStatus }
  > {
    try {
      const queue = await this.ensureQueue();
      const lockKey = `replay-lock:${jobId}`;
      const locked = await this.commandRedis.set(lockKey, "1", "EX", 30, "NX");
      if (locked !== "OK") {
        return { ok: false, reason: "not_replayable" };
      }

      try {
        const job = await queue.getJob(jobId);
        if (!job) {
          return { ok: false, reason: "not_found" };
        }

        const state = await job.getState();
        const status = mapBullStateToStatus(state);
        if (status !== "failed") {
          return { ok: false, reason: "not_replayable", currentStatus: status };
        }

        const replayMarkerKey = `replayed:${this.env.QUEUE_NAME}:${jobId}`;
        const claimed = await this.commandRedis.set(
          replayMarkerKey,
          "1",
          "EX",
          REPLAY_MARKER_TTL_SECONDS,
          "NX",
        );
        if (claimed !== "OK") {
          return { ok: false, reason: "not_replayable", currentStatus: "failed" };
        }

        let newJob: Job<WebhookJobPayload, JobExecutionResult>;
        try {
          newJob = await queue.add("webhook", {
            ...job.data,
            replayedFromJobId: jobId,
          });
        } catch (addErr) {
          await this.commandRedis.del(replayMarkerKey).catch(() => {});
          throw addErr;
        }
        await job.remove();

        return {
          ok: true,
          jobId: newJob.id ?? randomUUID(),
          originalTraceId: job.data.traceId,
        };
      } finally {
        await this.commandRedis.del(lockKey).catch(() => {});
      }
    } catch (err) {
      throw toQueueUnavailableError(err);
    }
  }

  startWorker(
    handler: JobHandler,
    concurrency: number,
    onFinalFailure?: (job: {
      id: string;
      data: WebhookJobPayload;
      attemptsMade: number;
      maxAttempts: number;
      failedReason: string;
    }) => void,
  ): void {
    if (this.closed || this.worker) return;

    // Omit lazyConnect so BullMQ's waitUntilReady waits for 'ready' across transient startup outages.
    this.workerRedis = new Redis(this.env.REDIS_URL, {
      maxRetriesPerRequest: null,
    });
    this.workerRedis.on("error", () => {});

    this.worker = new Worker<WebhookJobPayload, JobExecutionResult>(
      this.env.QUEUE_NAME,
      async (job) => {
        const maxAttempts = job.opts.attempts ?? this.env.QUEUE_MAX_ATTEMPTS;
        return handler({
          id: job.id ?? "",
          data: job.data,
          attemptsMade: job.attemptsMade + 1,
          maxAttempts,
        });
      },
      {
        connection: this.workerRedis,
        concurrency: Math.max(1, concurrency),
      },
    );
    this.worker.on("error", () => {});

    if (onFinalFailure) {
      this.worker.on("failed", (job, err) => {
        if (!job) return;
        const maxAttempts = job.opts.attempts ?? this.env.QUEUE_MAX_ATTEMPTS;
        if (job.attemptsMade >= maxAttempts) {
          onFinalFailure({
            id: job.id ?? "",
            data: job.data,
            attemptsMade: job.attemptsMade,
            maxAttempts,
            failedReason: err.message,
          });
        }
      });
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.worker) {
      await this.worker.close().catch(() => {});
      this.worker = null;
    }
    if (this.workerRedis) {
      await closeRedisClient(this.workerRedis);
      this.workerRedis = null;
    }
    if (this.queuePromise) {
      await this.queuePromise.catch(() => {});
    }
    if (this.queue) {
      await this.queue.close().catch(() => {});
      this.queue = null;
    }
    await closeRedisClient(this.commandRedis);
  }
}

interface InMemoryJob {
  id: string;
  seq: number;
  data: WebhookJobPayload;
  status: JobStatus;
  attemptsMade: number;
  maxAttempts: number;
  latencyMs?: number;
  outcome?: AgentOutcome;
  report?: DiagnosticReport;
  failedReason?: string;
  createdAt: string;
  finishedAt?: string;
}

class InMemoryQueueBackend implements QueueBackend {
  private readonly dedup = new Map<string, number>();
  private dedupSweepThreshold = DEDUP_SWEEP_BATCH;
  private readonly jobs = new Map<string, InMemoryJob>();
  private readonly completedJobIds: string[] = [];
  private readonly failedJobIds: string[] = [];
  private readonly waitingQueue: string[] = [];
  private readonly replayLocks = new Set<string>();
  private readonly replayedJobIds = new Set<string>();
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly activePromises = new Set<Promise<void>>();
  private nextJobId = 0;
  private handler: JobHandler | null = null;
  private concurrency = 1;
  private onFinalFailure?: (job: {
    id: string;
    data: WebhookJobPayload;
    attemptsMade: number;
    maxAttempts: number;
    failedReason: string;
  }) => void;
  private closed = false;

  constructor(
    private readonly env: AppEnv,
    private readonly simulateRedisDown?: () => boolean,
  ) {}

  private assertAvailable(): void {
    if (this.simulateRedisDown?.()) {
      throw new QueueUnavailableError("Redis unavailable (simulated)");
    }
    if (this.closed) {
      throw new QueueUnavailableError("Queue backend is closed");
    }
  }

  private toJobRecord(job: InMemoryJob): JobRecord {
    return {
      id: job.id,
      traceId: job.data.traceId,
      deliveryId: job.data.deliveryId,
      eventName: job.data.eventName,
      status: job.status,
      attemptsMade: job.attemptsMade,
      maxAttempts: job.maxAttempts,
      latencyMs: job.latencyMs,
      outcome: job.outcome,
      report: job.report,
      failedReason: job.failedReason,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
    };
  }

  async ping(): Promise<boolean> {
    if (this.simulateRedisDown?.() || this.closed) return false;
    return true;
  }

  async acquireDedup(deliveryId: string, ttlSeconds: number): Promise<boolean> {
    this.assertAvailable();
    const now = Date.now();
    const existing = this.dedup.get(deliveryId);
    if (existing !== undefined && existing > now) {
      return false;
    }
    if (this.dedup.size >= this.dedupSweepThreshold) {
      for (const [key, exp] of this.dedup) {
        if (exp <= now) {
          this.dedup.delete(key);
        }
      }
      this.dedupSweepThreshold = Math.max(
        DEDUP_SWEEP_BATCH,
        this.dedup.size + DEDUP_SWEEP_BATCH,
      );
    }
    this.dedup.set(deliveryId, now + ttlSeconds * 1000);
    return true;
  }

  async releaseDedup(deliveryId: string): Promise<void> {
    this.assertAvailable();
    this.dedup.delete(deliveryId);
  }

  async enqueue(payload: WebhookJobPayload): Promise<{ jobId: string }> {
    this.assertAvailable();
    const seq = ++this.nextJobId;
    const id = String(seq);
    const job: InMemoryJob = {
      id,
      seq,
      data: payload,
      status: "waiting",
      attemptsMade: 0,
      maxAttempts: this.env.QUEUE_MAX_ATTEMPTS,
      createdAt: new Date().toISOString(),
    };
    this.jobs.set(id, job);
    this.waitingQueue.push(id);
    this.pump();
    return { jobId: id };
  }

  async getQueueCounts(): Promise<QueueCounts> {
    this.assertAvailable();
    const counts: QueueCounts = {
      waiting: 0,
      active: 0,
      completed: 0,
      failed: 0,
      delayed: 0,
    };
    for (const job of this.jobs.values()) {
      counts[job.status] += 1;
    }
    return counts;
  }

  async listJobs(filter?: {
    status?: JobStatus;
    limit?: number;
  }): Promise<{ jobs: JobRecord[]; counts: QueueCounts }> {
    this.assertAvailable();
    const limit = Math.max(1, Math.min(200, filter?.limit ?? 50));
    const counts = await this.getQueueCounts();
    const filtered = Array.from(this.jobs.values())
      .filter((job) => (filter?.status ? job.status === filter.status : true))
      .sort((a, b) => b.seq - a.seq)
      .slice(0, limit)
      .map((job) => this.toJobRecord(job));
    return { jobs: filtered, counts };
  }

  async getJob(jobId: string): Promise<JobRecord | null> {
    this.assertAvailable();
    const job = this.jobs.get(jobId);
    return job ? this.toJobRecord(job) : null;
  }

  async replayJob(jobId: string): Promise<
    | { ok: true; jobId: string; originalTraceId: string }
    | { ok: false; reason: "not_found" | "not_replayable"; currentStatus?: JobStatus }
  > {
    this.assertAvailable();
    if (this.replayLocks.has(jobId)) {
      return { ok: false, reason: "not_replayable" };
    }
    this.replayLocks.add(jobId);

    try {
      const job = this.jobs.get(jobId);
      if (!job) {
        return { ok: false, reason: "not_found" };
      }
      if (job.status !== "failed") {
        return {
          ok: false,
          reason: "not_replayable",
          currentStatus: job.status,
        };
      }

      if (this.replayedJobIds.has(jobId)) {
        return {
          ok: false,
          reason: "not_replayable",
          currentStatus: "failed",
        };
      }

      this.replayedJobIds.add(jobId);
      let newJobId: string;
      try {
        ({ jobId: newJobId } = await this.enqueue({
          ...job.data,
          replayedFromJobId: jobId,
        }));
      } catch (err) {
        this.replayedJobIds.delete(jobId);
        throw err;
      }
      this.jobs.delete(jobId);

      return {
        ok: true,
        jobId: newJobId,
        originalTraceId: job.data.traceId,
      };
    } finally {
      this.replayLocks.delete(jobId);
    }
  }

  startWorker(
    handler: JobHandler,
    concurrency: number,
    onFinalFailure?: (job: {
      id: string;
      data: WebhookJobPayload;
      attemptsMade: number;
      maxAttempts: number;
      failedReason: string;
    }) => void,
  ): void {
    this.handler = handler;
    this.concurrency = Math.max(1, concurrency);
    this.onFinalFailure = onFinalFailure;
    this.pump();
  }

  private pump(): void {
    if (this.closed || !this.handler) return;

    while (
      this.activePromises.size < this.concurrency &&
      this.waitingQueue.length > 0
    ) {
      const jobId = this.waitingQueue.shift();
      if (!jobId) continue;
      const job = this.jobs.get(jobId);
      if (!job || job.status !== "waiting") continue;

      job.status = "active";
      job.attemptsMade += 1;

      const promise = this.runAttempt(job).finally(() => {
        this.activePromises.delete(promise);
        if (!this.closed) {
          this.pump();
        }
      });
      this.activePromises.add(promise);
    }
  }

  private async runAttempt(job: InMemoryJob): Promise<void> {
    if (!this.handler) return;
    const startedAt = Date.now();
    try {
      const result = await this.handler({
        id: job.id,
        data: job.data,
        attemptsMade: job.attemptsMade,
        maxAttempts: job.maxAttempts,
      });
      job.status = "completed";
      job.outcome = result.outcome;
      job.report = result.report;
      job.latencyMs = result.durationMs;
      job.finishedAt = new Date().toISOString();
      this.completedJobIds.push(job.id);
      while (this.completedJobIds.length > MAX_COMPLETED_JOBS) {
        const oldestId = this.completedJobIds.shift();
        if (oldestId !== undefined) {
          const candidate = this.jobs.get(oldestId);
          if (candidate && candidate.status === "completed") {
            this.jobs.delete(oldestId);
          }
        }
      }
    } catch (err) {
      const failedReason = err instanceof Error ? err.message : String(err);
      job.failedReason = failedReason;

      if (job.attemptsMade < job.maxAttempts && !this.closed) {
        job.status = "delayed";
        const delayMs =
          this.env.QUEUE_BACKOFF_MS * Math.pow(2, job.attemptsMade - 1);
        const timer = setTimeout(() => {
          this.retryTimers.delete(timer);
          if (this.closed) return;
          job.status = "waiting";
          this.waitingQueue.push(job.id);
          this.pump();
        }, delayMs);
        this.retryTimers.add(timer);
      } else {
        job.status = "failed";
        job.outcome = "dlq";
        job.latencyMs = Date.now() - startedAt;
        job.finishedAt = new Date().toISOString();
        this.failedJobIds.push(job.id);
        while (this.failedJobIds.length > MAX_FAILED_JOBS) {
          const oldestFailedId = this.failedJobIds.shift();
          if (oldestFailedId !== undefined) {
            const candidate = this.jobs.get(oldestFailedId);
            if (candidate && candidate.status === "failed") {
              this.jobs.delete(oldestFailedId);
            }
          }
        }
        this.onFinalFailure?.({
          id: job.id,
          data: job.data,
          attemptsMade: job.attemptsMade,
          maxAttempts: job.maxAttempts,
          failedReason,
        });
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.retryTimers) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    await Promise.allSettled(Array.from(this.activePromises));
  }
}

export function createQueueBackend(
  env: AppEnv,
  options?: { simulateRedisDown?: () => boolean },
): QueueBackend {
  if (env.REDIS_MODE === "memory") {
    return new InMemoryQueueBackend(env, options?.simulateRedisDown);
  }
  return new RedisQueueBackend(env, options?.simulateRedisDown);
}
