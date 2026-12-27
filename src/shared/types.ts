import type { Logger } from "pino";
import { z } from "zod";
import {
  DiagnosticReportSchema,
  RootCauseCategorySchema,
  type DiagnosticReport,
} from "../worker/harness/schemas.js";

export { DiagnosticReportSchema, RootCauseCategorySchema };
export type { DiagnosticReport };

export const WebhookJobPayloadSchema = z.object({
  traceId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  deliveryId: z.string().min(1),
  eventName: z.string().min(1),
  action: z.string().optional(),
  repository: z.object({
    owner: z.string().min(1),
    name: z.string().min(1),
    fullName: z.string().min(1),
  }),
  prNumber: z.number().int().positive().optional(),
  headSha: z.string().optional(),
  checkRunId: z.number().int().positive().optional(),
  receivedAt: z.string().datetime(),
  replayedFromJobId: z.string().optional(),
});
export type WebhookJobPayload = z.infer<typeof WebhookJobPayloadSchema>;

export type JobStatus =
  | "waiting"
  | "active"
  | "completed"
  | "failed"
  | "delayed";

export type AgentOutcome = "success" | "fallback" | "timeout" | "dlq";

export interface JobRecord {
  id: string;
  traceId: string;
  deliveryId: string;
  eventName: string;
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

export interface AgentRunResult {
  report: DiagnosticReport;
  outcome: Exclude<AgentOutcome, "dlq">;
  stepsUsed: number;
  durationMs: number;
  fallbackReason?: string;
}

declare module "express-serve-static-core" {
  interface Request {
    traceId: string;
    rawBody?: Buffer;
    log: Logger;
  }
}
