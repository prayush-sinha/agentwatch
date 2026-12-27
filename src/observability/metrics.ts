import { Counter, Gauge, Histogram, Registry } from "prom-client";

export interface AppMetrics {
  registry: Registry;
  webhookRequestsTotal: Counter<"event_type" | "status">;
  webhookRejectedTotal: Counter<"reason">;
  webhookDurationSeconds: Histogram<"status">;
  queueDepth: Gauge<"state">;
  agentRunsTotal: Counter<"outcome">;
  agentStepsHistogram: Histogram<string>;
  agentDurationSeconds: Histogram<string>;
}

export function createMetrics(registry?: Registry): AppMetrics {
  const reg = registry ?? new Registry();

  const webhookRequestsTotal = new Counter({
    name: "agentwatch_webhook_requests_total",
    help: "Total GitHub webhook requests received",
    labelNames: ["event_type", "status"] as const,
    registers: [reg],
  });

  const webhookRejectedTotal = new Counter({
    name: "agentwatch_webhook_rejected_total",
    help: "Total rejected GitHub webhook requests",
    labelNames: ["reason"] as const,
    registers: [reg],
  });

  const webhookDurationSeconds = new Histogram({
    name: "agentwatch_webhook_duration_seconds",
    help: "HTTP webhook ingestion latency in seconds",
    labelNames: ["status"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.5],
    registers: [reg],
  });

  const queueDepth = new Gauge({
    name: "agentwatch_queue_depth",
    help: "Current queue depth by job state",
    labelNames: ["state"] as const,
    registers: [reg],
  });

  const agentRunsTotal = new Counter({
    name: "agentwatch_agent_runs_total",
    help: "Total coding-agent diagnostic runs by outcome",
    labelNames: ["outcome"] as const,
    registers: [reg],
  });

  const agentStepsHistogram = new Histogram({
    name: "agentwatch_agent_steps_histogram",
    help: "Number of LLM steps used per diagnostic run",
    buckets: [1, 2, 3, 4, 5],
    registers: [reg],
  });

  const agentDurationSeconds = new Histogram({
    name: "agentwatch_agent_duration_seconds",
    help: "Coding-agent diagnostic run duration in seconds",
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [reg],
  });

  return {
    registry: reg,
    webhookRequestsTotal,
    webhookRejectedTotal,
    webhookDurationSeconds,
    queueDepth,
    agentRunsTotal,
    agentStepsHistogram,
    agentDurationSeconds,
  };
}
