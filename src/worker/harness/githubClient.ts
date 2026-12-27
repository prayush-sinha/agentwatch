import type { AppEnv } from "../../config/env.js";

export interface GitHubClient {
  fetchPrDiff(repoFullName: string, prNumber?: number): Promise<string>;
  fetchCheckLogs(
    repoFullName: string,
    checkRunId?: number,
    headSha?: string,
  ): Promise<string>;
  fetchFileSnippet(
    repoFullName: string,
    filePath: string,
    startLine: number,
    endLine: number,
    ref?: string,
  ): Promise<string>;
  listChangedFiles(repoFullName: string, prNumber?: number): Promise<string[]>;
  postDiagnosticComment(
    repoFullName: string,
    prNumber: number,
    body: string,
  ): Promise<void>;
}

const MOCK_FILES: Record<string, string[]> = {
  "src/math.ts": [
    "export function add(a: number, b: number): number {",
    "  return a + b;",
    "}",
    "",
    "export function divide(a: number, b: number): number {",
    "  // Bug: missing zero-divisor guard",
    "  return a / b;",
    "}",
  ],
  "tests/math.test.ts": [
    'import { describe, expect, it } from "vitest";',
    'import { divide } from "../src/math.js";',
    "",
    'describe("divide", () => {',
    '  it("throws on divide by zero", () => {',
    "    expect(() => divide(10, 0)).toThrow();",
    "  });",
    "});",
  ],
};

const MOCK_DIFF = [
  "diff --git a/src/math.ts b/src/math.ts",
  "index 1234567..89abcde 100644",
  "--- a/src/math.ts",
  "+++ b/src/math.ts",
  "@@ -1,4 +1,8 @@",
  " export function add(a: number, b: number): number {",
  "   return a + b;",
  " }",
  "+",
  "+export function divide(a: number, b: number): number {",
  "+  // Bug: missing zero-divisor guard",
  "+  return a / b;",
  "+}",
  "diff --git a/package-lock.json b/package-lock.json",
  "index 1111111..2222222 100644",
  "--- a/package-lock.json",
  "+++ b/package-lock.json",
  "@@ -1,2 +1,2 @@",
  '-  "version": "1.0.0"',
  '+  "version": "1.0.1"',
].join("\n");

const MOCK_LOGS = [
  "RUN  v3.0.9 /workspace",
  " FAIL  tests/math.test.ts > divide > throws on divide by zero",
  "AssertionError: expected [Function] to throw an error",
  " ❯ tests/math.test.ts:6:34",
  "      4| describe(\"divide\", () => {",
  "      5|   it(\"throws on divide by zero\", () => {",
  "      6|     expect(() => divide(10, 0)).toThrow();",
  "      7|   });",
  "Test Files  1 failed (1)",
  "     Tests  1 failed (1)",
].join("\n");

export class MockGitHubClient implements GitHubClient {
  public readonly postedComments: Array<{
    repoFullName: string;
    prNumber: number;
    body: string;
  }> = [];

  async fetchPrDiff(
    _repoFullName: string,
    _prNumber?: number,
  ): Promise<string> {
    return MOCK_DIFF;
  }

  async fetchCheckLogs(
    _repoFullName: string,
    _checkRunId?: number,
    _headSha?: string,
  ): Promise<string> {
    return MOCK_LOGS;
  }

  async fetchFileSnippet(
    _repoFullName: string,
    filePath: string,
    startLine: number,
    endLine: number,
    _ref?: string,
  ): Promise<string> {
    const lines = MOCK_FILES[filePath] ?? [
      `// Mock file ${filePath}`,
      "// No snippet content available in mock fixture.",
    ];
    const start = Math.max(1, startLine);
    const end = Math.min(lines.length, Math.max(start, endLine));
    const slice: string[] = [];
    for (let i = start; i <= end; i += 1) {
      const line = lines[i - 1];
      if (line !== undefined) {
        slice.push(`${i}: ${line}`);
      }
    }
    return slice.join("\n");
  }

  async listChangedFiles(
    _repoFullName: string,
    _prNumber?: number,
  ): Promise<string[]> {
    return ["src/math.ts", "tests/math.test.ts"];
  }

  async postDiagnosticComment(
    repoFullName: string,
    prNumber: number,
    body: string,
  ): Promise<void> {
    this.postedComments.push({ repoFullName, prNumber, body });
  }
}

export class LiveGitHubClient implements GitHubClient {
  constructor(
    private readonly token: string,
    private readonly baseUrl = "https://api.github.com",
  ) {}

  private async request(
    apiPath: string,
    options?: {
      method?: string;
      accept?: string;
      body?: string;
      signal?: AbortSignal;
    },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: options?.accept ?? "application/vnd.github+json",
      "User-Agent": "agentwatch",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (options?.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const res = await fetch(`${this.baseUrl}${apiPath}`, {
      method: options?.method ?? "GET",
      headers,
      body: options?.body,
      signal: options?.signal,
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `GitHub API ${options?.method ?? "GET"} ${apiPath} failed (${res.status}): ${detail.slice(0, 200)}`,
      );
    }

    return res;
  }

  async fetchPrDiff(repoFullName: string, prNumber?: number): Promise<string> {
    if (!prNumber) return "";
    const res = await this.request(
      `/repos/${repoFullName}/pulls/${prNumber}`,
      { accept: "application/vnd.github.diff" },
    );
    return res.text();
  }

  async fetchCheckLogs(
    repoFullName: string,
    checkRunId?: number,
    headSha?: string,
  ): Promise<string> {
    if (checkRunId) {
      const runRes = await this.request(
        `/repos/${repoFullName}/check-runs/${checkRunId}`,
      );
      const runData = (await runRes.json()) as {
        name?: string;
        conclusion?: string;
        output?: { title?: string; summary?: string; text?: string };
      };
      const annRes = await this.request(
        `/repos/${repoFullName}/check-runs/${checkRunId}/annotations?per_page=50`,
      );
      const annotations = (await annRes.json()) as Array<{
        path?: string;
        start_line?: number;
        annotation_level?: string;
        message?: string;
      }>;

      const parts = [
        runData.name ? `Check: ${runData.name} (${runData.conclusion ?? "unknown"})` : "",
        runData.output?.title ?? "",
        runData.output?.summary ?? "",
        runData.output?.text ?? "",
        ...annotations.map(
          (a) =>
            `${a.annotation_level ?? "error"} ${a.path ?? ""}:${a.start_line ?? 0} ${a.message ?? ""}`,
        ),
      ].filter((part) => part.trim().length > 0);
      return parts.join("\n");
    }

    if (headSha) {
      const listRes = await this.request(
        `/repos/${repoFullName}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=20`,
      );
      const payload = (await listRes.json()) as {
        check_runs?: Array<{
          id: number;
          name?: string;
          conclusion?: string | null;
          output?: { title?: string; summary?: string; text?: string };
        }>;
      };
      const failed = (payload.check_runs ?? []).filter(
        (r) => r.conclusion === "failure" || r.conclusion === "timed_out",
      );
      return failed
        .map((r) =>
          [
            `Check ${r.name ?? r.id} (${r.conclusion ?? "failed"})`,
            r.output?.title ?? "",
            r.output?.summary ?? "",
            r.output?.text ?? "",
          ]
            .filter(Boolean)
            .join("\n"),
        )
        .join("\n---\n");
    }

    return "";
  }

  async fetchFileSnippet(
    repoFullName: string,
    filePath: string,
    startLine: number,
    endLine: number,
    ref?: string,
  ): Promise<string> {
    const encodedPath = filePath
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const res = await this.request(
      `/repos/${repoFullName}/contents/${encodedPath}${query}`,
      { accept: "application/vnd.github.raw+json" },
    );
    const content = await res.text();
    const lines = content.split(/\r?\n/);
    const start = Math.max(1, startLine);
    const end = Math.min(lines.length, Math.max(start, endLine));
    const snippet: string[] = [];
    for (let i = start; i <= end; i += 1) {
      const line = lines[i - 1];
      if (line !== undefined) {
        snippet.push(`${i}: ${line}`);
      }
    }
    return snippet.join("\n");
  }

  async listChangedFiles(
    repoFullName: string,
    prNumber?: number,
  ): Promise<string[]> {
    if (!prNumber) return [];
    const res = await this.request(
      `/repos/${repoFullName}/pulls/${prNumber}/files?per_page=100`,
    );
    const files = (await res.json()) as Array<{ filename: string }>;
    return files.map((f) => f.filename);
  }

  async postDiagnosticComment(
    repoFullName: string,
    prNumber: number,
    body: string,
  ): Promise<void> {
    await this.request(
      `/repos/${repoFullName}/issues/${prNumber}/comments`,
      {
        method: "POST",
        body: JSON.stringify({ body }),
      },
    );
  }
}

export function createGitHubClient(
  env: Pick<AppEnv, "GITHUB_MODE" | "GITHUB_TOKEN">,
): GitHubClient {
  if (env.GITHUB_MODE === "live") {
    if (!env.GITHUB_TOKEN || env.GITHUB_TOKEN.trim().length === 0) {
      throw new Error('GITHUB_TOKEN is required when GITHUB_MODE is "live"');
    }
    return new LiveGitHubClient(env.GITHUB_TOKEN);
  }
  return new MockGitHubClient();
}
