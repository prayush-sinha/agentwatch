import type { AppEnv } from "../config/env.js";
import { createRequestLogger, type AppLogger } from "../observability/logger.js";
import type { AppMetrics } from "../observability/metrics.js";
import type { DiagnosticReport } from "../shared/types.js";
import { runDiagnosticHarness, type LlmClient } from "./harness/agentLoop.js";
import type { GitHubClient } from "./harness/githubClient.js";
import type { JobHandler } from "./queue.js";

function formatDiagnosticComment(
  traceId: string,
  report: DiagnosticReport,
): string {
  const files =
    report.suspected_files.length > 0
      ? report.suspected_files.map((f) => `- \`${f}\``).join("\n")
      : "- (none identified)";
  const steps = report.suggested_fix_steps
    .map((step, index) => `${index + 1}. ${step}`)
    .join("\n");

  return [
    `### AgentWatch Diagnostic Report`,
    `**Category:** \`${report.root_cause_category}\` | **Confidence:** ${(report.confidence * 100).toFixed(0)}% | **Trace ID:** \`${traceId}\``,
    "",
    report.summary,
    "",
    "**Suspected Files:**",
    files,
    "",
    "**Suggested Fix Steps:**",
    steps,
  ].join("\n");
}

export function createJobProcessor(deps: {
  env: AppEnv;
  githubClient: GitHubClient;
  llmClient: LlmClient;
  logger: AppLogger;
  metrics: AppMetrics;
}): JobHandler {
  return async (job) => {
    const reqLogger = createRequestLogger(deps.logger, job.data.traceId);

    const result = await runDiagnosticHarness(job.data, {
      githubClient: deps.githubClient,
      llmClient: deps.llmClient,
      maxSteps: deps.env.AGENT_MAX_STEPS,
      timeoutMs: deps.env.AGENT_TIMEOUT_MS,
      maxOutputTokens: deps.env.AGENT_MAX_OUTPUT_TOKENS,
      model: deps.env.ANTHROPIC_MODEL,
      logger: reqLogger,
    });

    if (job.data.prNumber !== undefined) {
      const commentBody = formatDiagnosticComment(
        job.data.traceId,
        result.report,
      );
      await deps.githubClient.postDiagnosticComment(
        job.data.repository.fullName,
        job.data.prNumber,
        commentBody,
      );
    }

    deps.metrics.agentRunsTotal.inc({ outcome: result.outcome });
    deps.metrics.agentStepsHistogram.observe(result.stepsUsed);
    deps.metrics.agentDurationSeconds.observe(result.durationMs / 1000);

    reqLogger.info(
      {
        jobId: job.id,
        outcome: result.outcome,
        stepsUsed: result.stepsUsed,
        durationMs: result.durationMs,
      },
      "Processed diagnostic job",
    );

    return {
      outcome: result.outcome,
      report: result.report,
      stepsUsed: result.stepsUsed,
      durationMs: result.durationMs,
    };
  };
}
