import type { Server } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { loadEnv, type AppEnv } from "../config/env.js";
import { createLogger, type AppLogger } from "../observability/logger.js";
import { createMetrics, type AppMetrics } from "../observability/metrics.js";
import "../shared/types.js";
import {
  createQueueBackend,
  QueueUnavailableError,
  type QueueBackend,
} from "../worker/queue.js";
import { authJwt } from "./middleware/authJwt.js";
import { traceContext } from "./middleware/traceContext.js";
import { verifySignature } from "./middleware/verifySignature.js";
import { createAdminRouter } from "./routes/admin.js";
import { createHealthRouter } from "./routes/health.js";
import { createWebhookRouter } from "./routes/webhooks.js";

export interface ApiAppDeps {
  env: AppEnv;
  queue: QueueBackend;
  logger: AppLogger;
  metrics: AppMetrics;
}

export function createApp(deps: ApiAppDeps): Express {
  const { env, queue, logger, metrics } = deps;
  const app = express();

  app.disable("x-powered-by");
  app.use(traceContext(logger));

  app.use(
    "/webhooks",
    express.raw({
      type: "*/*",
      limit: "1mb",
      verify: (req, _res, buf) => {
        (req as Request).rawBody = buf;
      },
    }),
    verifySignature(env.GITHUB_WEBHOOK_SECRET, metrics),
    createWebhookRouter({ env, queue, metrics }),
  );

  app.use(
    "/admin",
    express.json({ limit: "1mb" }),
    authJwt(env.JWT_SECRET),
    createAdminRouter({ queue }),
  );

  app.use(
    "/",
    createHealthRouter({ queue, metrics, metricsToken: env.METRICS_TOKEN }),
  );

  app.use(
    (err: unknown, req: Request, res: Response, _next: NextFunction) => {
      const traceId = req.traceId;
      const bodyParserErr = err as { type?: string } | null;

      if (bodyParserErr?.type === "entity.too.large") {
        res.status(413).json({ error: "Payload too large", traceId });
        return;
      }

      if (err instanceof SyntaxError) {
        res.status(400).json({ error: "Invalid JSON payload", traceId });
        return;
      }

      if (err instanceof QueueUnavailableError) {
        res.status(503).json({ error: "Queue backend unavailable", traceId });
        return;
      }

      req.log?.error({ err }, "Unhandled error in API request");
      res.status(500).json({ error: "Internal server error", traceId });
    },
  );

  return app;
}

export async function startApiServer(
  env: AppEnv = loadEnv(),
): Promise<{ server: Server; close: () => Promise<void> }> {
  const logger = createLogger(env);
  const metrics = createMetrics();
  const queue = createQueueBackend(env);
  const app = createApp({ env, queue, logger, metrics });

  const server = await new Promise<Server>((resolve, reject) => {
    const srv = app.listen(env.PORT, () => {
      srv.off("error", reject);
      resolve(srv);
    });
    srv.once("error", reject);
  });

  logger.info({ port: env.PORT }, "Gateway API listening");

  let closing: Promise<void> | null = null;
  const close = async (): Promise<void> => {
    if (closing) {
      return closing;
    }
    closing = (async () => {
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);

      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });

      await queue.close();
    })();
    return closing;
  };

  const onSignal = (signal: NodeJS.Signals) => {
    logger.info({ signal }, "Shutting down Gateway API");
    void close()
      .then(() => {
        process.exit(0);
      })
      .catch((err) => {
        logger.error({ err }, "Error during Gateway API shutdown");
        process.exit(1);
      });
  };

  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  return { server, close };
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? "")).href;

if (isMainModule) {
  startApiServer().catch((err) => {
    console.error("Failed to start Gateway API", err);
    process.exit(1);
  });
}
