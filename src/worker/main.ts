import http, { type Server } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isAuthorizedMetricsRequest } from "../api/routes/health.js";
import { loadEnv, type AppEnv } from "../config/env.js";
import { createLogger } from "../observability/logger.js";
import { createMetrics } from "../observability/metrics.js";
import { createLlmClient } from "./harness/agentLoop.js";
import { createGitHubClient } from "./harness/githubClient.js";
import { createJobProcessor } from "./processor.js";
import { createQueueBackend, type QueueBackend } from "./queue.js";

export async function startWorkerProcess(envOverride?: AppEnv): Promise<{
  server: Server;
  queue: QueueBackend;
  close: () => Promise<void>;
}> {
  const env = envOverride ?? loadEnv();
  const logger = createLogger(env);
  const metrics = createMetrics();
  const queue = createQueueBackend(env);
  const githubClient = createGitHubClient(env);
  const llmClient = createLlmClient(env);

  const processor = createJobProcessor({
    env,
    githubClient,
    llmClient,
    logger,
    metrics,
  });

  queue.startWorker(processor, env.WORKER_CONCURRENCY, (job) => {
    metrics.agentRunsTotal.inc({ outcome: "dlq" });
    logger.error(
      {
        trace_id: job.data.traceId,
        jobId: job.id,
        attemptsMade: job.attemptsMade,
        maxAttempts: job.maxAttempts,
        failedReason: job.failedReason,
      },
      "Job exhausted retry attempts and entered DLQ",
    );
  });

  const server = http.createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          service: "agent-worker",
          uptimeSeconds: Math.floor(process.uptime()),
        }),
      );
      return;
    }

    if (req.method === "GET" && urlPath === "/metrics") {
      if (
        !isAuthorizedMetricsRequest(
          req.headers.authorization,
          env.METRICS_TOKEN,
        )
      ) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      void metrics.registry
        .metrics()
        .then((body) => {
          res.writeHead(200, { "Content-Type": metrics.registry.contentType });
          res.end(body);
        })
        .catch(() => {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Failed to collect metrics" }));
        });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(env.WORKER_METRICS_PORT, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  logger.info(
    {
      port: env.WORKER_METRICS_PORT,
      concurrency: env.WORKER_CONCURRENCY,
      redisMode: env.REDIS_MODE,
    },
    "AgentWatch worker started",
  );

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;

    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    }).catch(() => {});

    await queue.close();
  };

  return { server, queue, close };
}

const entryPath = process.argv[1];
const isMainModule =
  entryPath !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(entryPath)).href;

if (isMainModule) {
  startWorkerProcess()
    .then(({ close }) => {
      let shuttingDown = false;
      const shutdown = (signal: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        void close()
          .then(() => {
            process.exit(0);
          })
          .catch(() => {
            process.stderr.write(`Error during ${signal} shutdown\n`);
            process.exit(1);
          });
      };

      process.on("SIGTERM", () => shutdown("SIGTERM"));
      process.on("SIGINT", () => shutdown("SIGINT"));
    })
    .catch((err) => {
      process.stderr.write(
        `Worker failed to start: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
      );
      process.exit(1);
    });
}
