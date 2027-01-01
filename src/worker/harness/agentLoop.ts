import Anthropic from "@anthropic-ai/sdk";
import type { AppEnv } from "../../config/env.js";
import type { AppLogger } from "../../observability/logger.js";
import type { AgentRunResult, WebhookJobPayload } from "../../shared/types.js";
import type { GitHubClient } from "./githubClient.js";
import { DiagnosticReportSchema, type DiagnosticReport } from "./schemas.js";
import {
  AGENT_TOOLS,
  executeReadOnlyTool,
  stripUnwantedDiffSections,
  truncateToBudget,
} from "./tools.js";

export interface LlmToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export type LlmContentBlock =
  | { type: "text"; text: string }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string;
      is_error?: boolean;
    };

export interface LlmMessage {
  role: "user" | "assistant";
  content: string | LlmContentBlock[];
}

export interface LlmMessageResponse {
  stop_reason: string | null;
  content: LlmContentBlock[];
}

export interface LlmClient {
  createMessage(
    params: {
      model: string;
      max_tokens: number;
      system: string;
      tools: LlmToolDefinition[];
      messages: LlmMessage[];
    },
    options?: { signal?: AbortSignal },
  ): Promise<LlmMessageResponse>;
}

class MockLlmClient implements LlmClient {
  async createMessage(
    params: {
      model: string;
      max_tokens: number;
      system: string;
      tools: LlmToolDefinition[];
      messages: LlmMessage[];
    },
    options?: { signal?: AbortSignal },
  ): Promise<LlmMessageResponse> {
    if (options?.signal?.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    const hasToolResult = params.messages.some(
      (msg) =>
        Array.isArray(msg.content) &&
        msg.content.some((block) => block.type === "tool_result"),
    );

    if (!hasToolResult) {
      return {
        stop_reason: "tool_use",
        content: [
          {
            type: "tool_use",
            id: "mock-tool-1",
            name: "get_failing_log_lines",
            input: { tail_lines: 30 },
          },
        ],
      };
    }

    const report: DiagnosticReport = {
      root_cause_category: "test_failure",
      summary:
        "divide(10, 0) in src/math.ts does not throw on zero divisor, failing tests/math.test.ts.",
      suspected_files: ["src/math.ts", "tests/math.test.ts"],
      suggested_fix_steps: [
        "Guard against b === 0 in divide(a, b) inside src/math.ts and throw an Error.",
        "Re-run Vitest suite to verify divide(10, 0) throws as expected.",
      ],
      confidence: 0.92,
    };

    return {
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify(report) }],
    };
  }
}

class LiveAnthropicLlmClient implements LlmClient {
  private readonly client: Anthropic;

  constructor(apiKey: string) {
    this.client = new Anthropic({ apiKey });
  }

  async createMessage(
    params: {
      model: string;
      max_tokens: number;
      system: string;
      tools: LlmToolDefinition[];
      messages: LlmMessage[];
    },
    options?: { signal?: AbortSignal },
  ): Promise<LlmMessageResponse> {
    const response = await this.client.messages.create(
      {
        model: params.model,
        max_tokens: params.max_tokens,
        system: params.system,
        tools:
          params.tools as unknown as Anthropic.Messages.MessageCreateParamsNonStreaming["tools"],
        messages:
          params.messages as unknown as Anthropic.Messages.MessageCreateParamsNonStreaming["messages"],
      },
      { signal: options?.signal },
    );

    const blocks: LlmContentBlock[] = [];
    for (const block of response.content) {
      if (block.type === "text") {
        blocks.push({ type: "text", text: block.text });
      } else if (block.type === "tool_use") {
        blocks.push({
          type: "tool_use",
          id: block.id,
          name: block.name,
          input:
            block.input && typeof block.input === "object"
              ? (block.input as Record<string, unknown>)
              : {},
        });
      }
    }

    return {
      stop_reason: response.stop_reason,
      content: blocks,
    };
  }
}

export function createLlmClient(
  env: Pick<AppEnv, "ANTHROPIC_MODE" | "ANTHROPIC_API_KEY">,
): LlmClient {
  if (env.ANTHROPIC_MODE === "live") {
    if (!env.ANTHROPIC_API_KEY || env.ANTHROPIC_API_KEY.trim().length === 0) {
      throw new Error(
        'ANTHROPIC_API_KEY is required when ANTHROPIC_MODE is "live"',
      );
    }
    return new LiveAnthropicLlmClient(env.ANTHROPIC_API_KEY);
  }
  return new MockLlmClient();
}

function classifyFallbackCategory(
  logs: string,
): DiagnosticReport["root_cause_category"] {
  const lower = logs.toLowerCase();
  if (/error ts\d+|typeerror|tsc\b/.test(lower)) return "type_error";
  if (/eslint|lint error|prettier/.test(lower)) return "lint_error";
  if (/err_module_not_found|cannot find module|eresolve|npm err!/.test(lower)) {
    return "dependency";
  }
  if (/enoent|invalid env|configuration|missing .*secret/.test(lower)) {
    return "config";
  }
  if (/fail\b|assertionerror|vitest|jest|expect\(/.test(lower)) {
    return "test_failure";
  }
  return "unknown";
}

export function buildFallbackReport(
  logs: string,
  changedFiles: string[],
  reason: string,
): DiagnosticReport {
  const category = classifyFallbackCategory(logs);
  const safeReason = reason.trim() || "diagnostic fallback";
  const rawSummary = `Automated fallback diagnostic (${safeReason}); detected ${category} signals in CI output.`;
  const summary =
    rawSummary.length > 500
      ? rawSummary.slice(0, 500)
      : rawSummary.length < 10
        ? "Automated fallback diagnostic report generated."
        : rawSummary;

  return {
    root_cause_category: category,
    summary,
    suspected_files: changedFiles.slice(0, 10),
    suggested_fix_steps: [
      "Inspect the failing CI log tail and changed files listed in this report.",
      "Reproduce the failure locally and verify the fix before re-running CI.",
    ],
    confidence: safeReason === "timeout" ? 0.2 : 0.3,
  };
}

class HarnessTimeoutError extends Error {
  constructor() {
    super("Agent harness wall-clock timeout exceeded");
    this.name = "HarnessTimeoutError";
  }
}

class ContextFetchError extends Error {
  constructor(public readonly originalError: unknown) {
    super(
      originalError instanceof Error
        ? originalError.message
        : "GitHub context fetch failed",
    );
    this.name = "ContextFetchError";
  }
}

function stripMarkdownJsonFences(text: string): string {
  const trimmed = text.trim();
  const fenceMatch = trimmed.match(
    /^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```\s*$/i,
  );
  return fenceMatch?.[1] !== undefined ? fenceMatch[1].trim() : trimmed;
}

const SYSTEM_PROMPT = [
  "You are AgentWatch, a read-only CI failure diagnostic assistant.",
  "Use only the provided diff, logs, and read-only tools to diagnose the root cause.",
  "Do not propose destructive mutations; only produce a strict JSON object matching this schema:",
  '{"root_cause_category":"test_failure|type_error|lint_error|dependency|config|unknown","summary":"10..500 chars","suspected_files":["path"],"suggested_fix_steps":["1..5 steps"],"confidence":0.0..1.0}',
  "Return ONLY valid JSON when finished.",
].join("\n");

export async function runDiagnosticHarness(
  input: WebhookJobPayload,
  deps: {
    githubClient: GitHubClient;
    llmClient: LlmClient;
    maxSteps: number;
    timeoutMs: number;
    maxOutputTokens: number;
    model?: string;
    logger: AppLogger;
  },
): Promise<AgentRunResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let stepsUsed = 0;
  let changedFiles: string[] = [];
  let logs = "";

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new HarnessTimeoutError();
      controller.abort(err);
      reject(err);
    }, deps.timeoutMs);
  });

  const executeLoop = async (): Promise<AgentRunResult> => {
    const repoFullName = input.repository.fullName;

    let rawDiff = "";
    let rawLogs = "";
    try {
      [changedFiles, rawDiff, rawLogs] = await Promise.all([
        deps.githubClient.listChangedFiles(
          repoFullName,
          input.prNumber,
          controller.signal,
        ),
        deps.githubClient.fetchPrDiff(
          repoFullName,
          input.prNumber,
          controller.signal,
        ),
        deps.githubClient.fetchCheckLogs(
          repoFullName,
          input.checkRunId,
          input.headSha,
          controller.signal,
        ),
      ]);
    } catch (err) {
      throw new ContextFetchError(err);
    }

    const diff = truncateToBudget(stripUnwantedDiffSections(rawDiff), 12_000);
    logs = truncateToBudget(rawLogs, 8_000, true);

    const messages: LlmMessage[] = [
      {
        role: "user",
        content: [
          `Repository: ${repoFullName}`,
          `Event: ${input.eventName}${input.action ? ` (${input.action})` : ""}`,
          input.prNumber !== undefined ? `PR: #${input.prNumber}` : "",
          input.headSha ? `SHA: ${input.headSha}` : "",
          `Changed files:\n${changedFiles.join("\n") || "(none)"}`,
          `PR diff (truncated):\n${diff || "(empty)"}`,
          `Failing CI log tail:\n${logs || "(empty)"}`,
        ]
          .filter(Boolean)
          .join("\n\n"),
      },
    ];

    const model = deps.model ?? "claude-sonnet-4-20250514";
    const toolCtx = {
      repoFullName,
      headSha: input.headSha,
      changedFiles,
      logs,
      githubClient: deps.githubClient,
      signal: controller.signal,
    };

    while (stepsUsed < deps.maxSteps) {
      if (controller.signal.aborted || timedOut) {
        throw new HarnessTimeoutError();
      }

      stepsUsed += 1;
      const response = await deps.llmClient.createMessage(
        {
          model,
          max_tokens: deps.maxOutputTokens,
          system: SYSTEM_PROMPT,
          tools: AGENT_TOOLS,
          messages,
        },
        { signal: controller.signal },
      );

      if (controller.signal.aborted || timedOut) {
        throw new HarnessTimeoutError();
      }

      if (response.stop_reason === "tool_use") {
        if (stepsUsed >= deps.maxSteps) {
          return {
            report: buildFallbackReport(
              logs,
              changedFiles,
              "max_steps_exhausted",
            ),
            outcome: "fallback",
            stepsUsed,
            durationMs: Date.now() - startedAt,
            fallbackReason: "max_steps_exhausted",
          };
        }

        const toolUses = response.content.filter(
          (
            block,
          ): block is Extract<LlmContentBlock, { type: "tool_use" }> =>
            block.type === "tool_use",
        );

        if (toolUses.length === 0) {
          return {
            report: buildFallbackReport(logs, changedFiles, "empty_tool_use"),
            outcome: "fallback",
            stepsUsed,
            durationMs: Date.now() - startedAt,
            fallbackReason: "empty_tool_use",
          };
        }

        messages.push({
          role: "assistant",
          content: response.content,
        });

        const toolResults: LlmContentBlock[] = [];
        for (const call of toolUses) {
          const toolOutput = await executeReadOnlyTool(
            call.name,
            call.input,
            toolCtx,
          );
          toolResults.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: toolOutput.content,
            is_error: toolOutput.isError,
          });
        }

        messages.push({
          role: "user",
          content: toolResults,
        });
        continue;
      }

      const rawText = response.content
        .filter(
          (block): block is Extract<LlmContentBlock, { type: "text" }> =>
            block.type === "text",
        )
        .map((block) => block.text)
        .join("\n")
        .trim();

      const cleaned = stripMarkdownJsonFences(rawText);
      try {
        const parsedJson: unknown = JSON.parse(cleaned);
        const validated = DiagnosticReportSchema.safeParse(parsedJson);
        if (validated.success) {
          return {
            report: validated.data,
            outcome: "success",
            stepsUsed,
            durationMs: Date.now() - startedAt,
          };
        }
        deps.logger.warn(
          { issues: validated.error.issues },
          "DiagnosticReportSchema validation failed; using fallback",
        );
      } catch (parseErr) {
        deps.logger.warn(
          { err: parseErr },
          "Failed to parse LLM JSON output; using fallback",
        );
      }

      return {
        report: buildFallbackReport(
          logs,
          changedFiles,
          "invalid_diagnostic_json",
        ),
        outcome: "fallback",
        stepsUsed,
        durationMs: Date.now() - startedAt,
        fallbackReason: "invalid_diagnostic_json",
      };
    }

    return {
      report: buildFallbackReport(logs, changedFiles, "max_steps_exhausted"),
      outcome: "fallback",
      stepsUsed,
      durationMs: Date.now() - startedAt,
      fallbackReason: "max_steps_exhausted",
    };
  };

  try {
    return await Promise.race([executeLoop(), timeoutPromise]);
  } catch (err) {
    if (
      timedOut ||
      err instanceof HarnessTimeoutError ||
      controller.signal.aborted ||
      (err instanceof Error && err.name === "AbortError")
    ) {
      deps.logger.warn(
        { timeoutMs: deps.timeoutMs, stepsUsed },
        "Agent harness timed out; emitting fallback report",
      );
      return {
        report: buildFallbackReport(logs, changedFiles, "timeout"),
        outcome: "timeout",
        stepsUsed,
        durationMs: Date.now() - startedAt,
        fallbackReason: "timeout",
      };
    }

    if (err instanceof ContextFetchError) {
      throw err.originalError;
    }

    const reason = err instanceof Error ? err.message : "llm_error";
    deps.logger.warn(
      { err, stepsUsed },
      "LLM call failed; emitting fallback diagnostic report",
    );
    return {
      report: buildFallbackReport(logs, changedFiles, "llm_error"),
      outcome: "fallback",
      stepsUsed,
      durationMs: Date.now() - startedAt,
      fallbackReason: reason,
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
