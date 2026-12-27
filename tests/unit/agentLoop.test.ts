import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../../src/observability/logger.js";
import type { WebhookJobPayload } from "../../src/shared/types.js";
import {
  type LlmClient,
  runDiagnosticHarness,
} from "../../src/worker/harness/agentLoop.js";
import { MockGitHubClient } from "../../src/worker/harness/githubClient.js";
import { DiagnosticReportSchema } from "../../src/worker/harness/schemas.js";

const BASE_INPUT: WebhookJobPayload = {
  traceId: "11111111-1111-4111-8111-111111111111",
  deliveryId: "delivery-1",
  eventName: "pull_request",
  action: "opened",
  repository: {
    owner: "acme",
    name: "agentwatch-demo",
    fullName: "acme/agentwatch-demo",
  },
  prNumber: 42,
  headSha: "deadbeef",
  receivedAt: new Date().toISOString(),
};

const VALID_REPORT = {
  root_cause_category: "test_failure",
  summary: "divide(10, 0) fails to throw an Error on zero divisor.",
  suspected_files: ["src/math.ts", "tests/math.test.ts"],
  suggested_fix_steps: [
    "Throw an Error when b === 0 in src/math.ts.",
    "Run npm test to verify tests/math.test.ts passes.",
  ],
  confidence: 0.91,
};

function createTestLogger() {
  return createLogger({ LOG_LEVEL: "silent", LOG_ASYNC: false });
}

describe("runDiagnosticHarness", () => {
  it("completes a tool_use -> end_turn JSON flow with outcome: success", async () => {
    const githubClient = new MockGitHubClient();
    const llmClient: LlmClient = {
      createMessage: vi
        .fn()
        .mockResolvedValueOnce({
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "call-1",
              name: "get_file_snippet",
              input: { path: "src/math.ts", start_line: 1, end_line: 8 },
            },
          ],
        })
        .mockResolvedValueOnce({
          stop_reason: "end_turn",
          content: [{ type: "text", text: JSON.stringify(VALID_REPORT) }],
        }),
    };

    const result = await runDiagnosticHarness(BASE_INPUT, {
      githubClient,
      llmClient,
      maxSteps: 5,
      timeoutMs: 5_000,
      maxOutputTokens: 1_500,
      logger: createTestLogger(),
    });

    expect(result.outcome).toBe("success");
    expect(result.stepsUsed).toBe(2);
    expect(DiagnosticReportSchema.safeParse(result.report).success).toBe(true);
    expect(result.report).toEqual(VALID_REPORT);
  });

  it("strips markdown ```json fences and validates DiagnosticReportSchema", async () => {
    const githubClient = new MockGitHubClient();
    const fencedJson = ["```json", JSON.stringify(VALID_REPORT, null, 2), "```"].join(
      "\n",
    );
    const llmClient: LlmClient = {
      createMessage: vi.fn().mockResolvedValueOnce({
        stop_reason: "end_turn",
        content: [{ type: "text", text: fencedJson }],
      }),
    };

    const result = await runDiagnosticHarness(BASE_INPUT, {
      githubClient,
      llmClient,
      maxSteps: 5,
      timeoutMs: 5_000,
      maxOutputTokens: 1_500,
      logger: createTestLogger(),
    });

    expect(result.outcome).toBe("success");
    expect(result.stepsUsed).toBe(1);
    expect(DiagnosticReportSchema.safeParse(result.report).success).toBe(true);
  });

  it("returns fallback report when maxSteps is exhausted by endless tool_use responses", async () => {
    const githubClient = new MockGitHubClient();
    const llmClient: LlmClient = {
      createMessage: vi.fn().mockResolvedValue({
        stop_reason: "tool_use",
        content: [
          {
            type: "tool_use",
            id: "loop-call",
            name: "list_changed_files",
            input: {},
          },
        ],
      }),
    };

    const result = await runDiagnosticHarness(BASE_INPUT, {
      githubClient,
      llmClient,
      maxSteps: 3,
      timeoutMs: 5_000,
      maxOutputTokens: 1_500,
      logger: createTestLogger(),
    });

    expect(result.outcome).toBe("fallback");
    expect(result.stepsUsed).toBe(3);
    expect(result.fallbackReason).toBe("max_steps_exhausted");
    expect(DiagnosticReportSchema.safeParse(result.report).success).toBe(true);
    expect(llmClient.createMessage).toHaveBeenCalledTimes(3);
  });

  it("enforces timeoutMs via AbortController and Promise.race against an uncooperative never-resolving LLM", async () => {
    const githubClient = new MockGitHubClient();
    let capturedSignal: AbortSignal | undefined;

    const llmClient: LlmClient = {
      createMessage: vi.fn((_params, options) => {
        capturedSignal = options?.signal;
        return new Promise(() => {
          // Intentionally never resolves and ignores abort signal.
        });
      }),
    };

    const start = Date.now();
    const result = await runDiagnosticHarness(BASE_INPUT, {
      githubClient,
      llmClient,
      maxSteps: 5,
      timeoutMs: 100,
      maxOutputTokens: 1_500,
      logger: createTestLogger(),
    });
    const elapsedMs = Date.now() - start;

    expect(result.outcome).toBe("timeout");
    expect(capturedSignal?.aborted).toBe(true);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(DiagnosticReportSchema.safeParse(result.report).success).toBe(true);
  });

  it.each([
    ["malformed JSON", "{not valid json"],
    [
      "Zod schema violation",
      JSON.stringify({
        root_cause_category: "not_a_real_category",
        summary: "short",
        suspected_files: [],
        suggested_fix_steps: [],
        confidence: 99,
      }),
    ],
  ])(
    "returns fallback report on %s from LLM",
    async (_label, responseText) => {
      const githubClient = new MockGitHubClient();
      const llmClient: LlmClient = {
        createMessage: vi.fn().mockResolvedValueOnce({
          stop_reason: "end_turn",
          content: [{ type: "text", text: responseText }],
        }),
      };

      const result = await runDiagnosticHarness(BASE_INPUT, {
        githubClient,
        llmClient,
        maxSteps: 5,
        timeoutMs: 5_000,
        maxOutputTokens: 1_500,
        logger: createTestLogger(),
      });

      expect(result.outcome).toBe("fallback");
      expect(DiagnosticReportSchema.safeParse(result.report).success).toBe(true);
    },
  );

  it("returns fallback report when llmClient.createMessage rejects", async () => {
    const githubClient = new MockGitHubClient();
    const llmClient: LlmClient = {
      createMessage: vi.fn().mockRejectedValueOnce(new Error("Anthropic 529")),
    };

    const result = await runDiagnosticHarness(BASE_INPUT, {
      githubClient,
      llmClient,
      maxSteps: 5,
      timeoutMs: 5_000,
      maxOutputTokens: 1_500,
      logger: createTestLogger(),
    });

    expect(result.outcome).toBe("fallback");
    expect(DiagnosticReportSchema.safeParse(result.report).success).toBe(true);
  });
});
