import { describe, expect, it, vi } from "vitest";
import type { GitHubClient } from "../../src/worker/harness/githubClient.js";
import {
  executeReadOnlyTool,
  stripUnwantedDiffSections,
  truncateToBudget,
  validateToolPath,
} from "../../src/worker/harness/tools.js";

describe("stripUnwantedDiffSections", () => {
  it("strips root and nested lockfiles, binaries, and minified assets while preserving source diffs", () => {
    const rawDiff = [
      "diff --git a/src/math.ts b/src/math.ts",
      "index 111..222 100644",
      "--- a/src/math.ts",
      "+++ b/src/math.ts",
      "@@ -1 +1 @@",
      "-export const x = 1;",
      "+export const x = 2;",
      "diff --git a/package-lock.json b/package-lock.json",
      "--- a/package-lock.json",
      "+++ b/package-lock.json",
      "+lockfile noise",
      "diff --git a/packages/a/pnpm-lock.yaml b/packages/a/pnpm-lock.yaml",
      "--- a/packages/a/pnpm-lock.yaml",
      "+++ b/packages/a/pnpm-lock.yaml",
      "+nested pnpm lock",
      "diff --git a/yarn.lock b/yarn.lock",
      "+yarn lock",
      "diff --git a/services/api/poetry.lock b/services/api/poetry.lock",
      "+poetry lock",
      "diff --git a/assets/logo.png b/assets/logo.png",
      "GIT binary patch",
      "literal 1234",
      "diff --git a/assets/icon.bin b/assets/icon.bin",
      "Binary files a/assets/icon.bin and b/assets/icon.bin differ",
      "diff --git a/public/bundle.min.js b/public/bundle.min.js",
      "+!function(){console.log(1)}();",
      "diff --git a/tests/math.test.ts b/tests/math.test.ts",
      "--- a/tests/math.test.ts",
      "+++ b/tests/math.test.ts",
      "+expect(x).toBe(2);",
    ].join("\n");

    const stripped = stripUnwantedDiffSections(rawDiff);

    expect(stripped).toContain("diff --git a/src/math.ts b/src/math.ts");
    expect(stripped).toContain("diff --git a/tests/math.test.ts b/tests/math.test.ts");
    expect(stripped).not.toContain("package-lock.json");
    expect(stripped).not.toContain("pnpm-lock.yaml");
    expect(stripped).not.toContain("yarn.lock");
    expect(stripped).not.toContain("poetry.lock");
    expect(stripped).not.toContain("logo.png");
    expect(stripped).not.toContain("GIT binary patch");
    expect(stripped).not.toContain("icon.bin");
    expect(stripped).not.toContain("bundle.min.js");
  });
});

describe("truncateToBudget", () => {
  it("keeps text unchanged when within budget", () => {
    expect(truncateToBudget("hello", 10)).toBe("hello");
    expect(truncateToBudget("hello", 0)).toBe("");
  });

  it("truncates from head by default and preserves tail when keepTail=true", () => {
    const input = "HEAD_0123456789_MIDDLE_0123456789_TAIL";

    const headTruncated = truncateToBudget(input, 25);
    expect(headTruncated.length).toBeLessThanOrEqual(25);
    expect(headTruncated.startsWith("HEAD_")).toBe(true);
    expect(headTruncated).toContain("...[truncated]");

    const tailTruncated = truncateToBudget(input, 25, true);
    expect(tailTruncated.length).toBeLessThanOrEqual(25);
    expect(tailTruncated.endsWith("_TAIL")).toBe(true);
    expect(tailTruncated).toContain("...[truncated]");
  });
});

describe("validateToolPath", () => {
  const allowed = ["src/math.ts", "tests/math.test.ts"];

  it("accepts valid POSIX relative paths inside allowedFiles", () => {
    expect(validateToolPath("src/math.ts", allowed)).toEqual({
      ok: true,
      normalized: "src/math.ts",
    });
    expect(validateToolPath("./src/math.ts", allowed)).toEqual({
      ok: true,
      normalized: "src/math.ts",
    });
  });

  it.each([
    ["empty", ""],
    ["whitespace", "   "],
    ["null byte", "src/math.ts\0.png"],
    ["backslash", "src\\math.ts"],
    ["url-encoded traversal lowercase", "%2e%2e/src/math.ts"],
    ["url-encoded traversal uppercase", "src/%2E%2E/secret.ts"],
    ["leading slash", "/etc/passwd"],
    ["windows drive backslash", "C:\\Windows\\System32\\cmd.exe"],
    ["windows drive forward slash", "C:/src/math.ts"],
    ["dot-dot traversal", "../src/math.ts"],
    ["nested dot-dot traversal", "src/../../etc/passwd"],
    ["backtick shell metachar", "src/math.ts`id`"],
    ["subshell $(", "src/$(whoami).ts"],
    ["semicolon", "src/math.ts;rm -rf /"],
    ["pipe", "src/math.ts|cat"],
    ["ampersand", "src/math.ts&&id"],
    ["redirect >", "src/math.ts>out"],
    ["redirect <", "src/math.ts<in"],
    ["not in allowedFiles", "src/secrets.ts"],
  ])("rejects unsafe or disallowed path (%s)", (_label, candidate) => {
    const res = validateToolPath(candidate, allowed);
    expect(res.ok).toBe(false);
  });
});

describe("executeReadOnlyTool", () => {
  function createMockClient(): GitHubClient {
    return {
      fetchPrDiff: vi.fn(async () => ""),
      fetchCheckLogs: vi.fn(async () => ""),
      fetchFileSnippet: vi.fn(async (_repo, filePath, start, end) => `${filePath}:${start}-${end}`),
      listChangedFiles: vi.fn(async () => ["src/math.ts"]),
      postDiagnosticComment: vi.fn(async () => {}),
    };
  }

  it("executes list_changed_files, get_file_snippet, and get_failing_log_lines", async () => {
    const githubClient = createMockClient();
    const ctx = {
      repoFullName: "acme/repo",
      headSha: "abc123",
      changedFiles: ["src/math.ts", "tests/math.test.ts"],
      logs: [
        "line 1: setup",
        "line 2: ERROR TS2322 type mismatch",
        "line 3: FAIL tests/math.test.ts",
        "line 4: done",
      ].join("\n"),
      githubClient,
    };

    const listRes = await executeReadOnlyTool("list_changed_files", {}, ctx);
    expect(listRes.isError).toBe(false);
    expect(JSON.parse(listRes.content)).toEqual({
      files: ["src/math.ts", "tests/math.test.ts"],
    });

    const snippetRes = await executeReadOnlyTool(
      "get_file_snippet",
      { path: "src/math.ts", start_line: 1, end_line: 20 },
      ctx,
    );
    expect(snippetRes.isError).toBe(false);
    expect(snippetRes.content).toBe("src/math.ts:1-20");
    expect(githubClient.fetchFileSnippet).toHaveBeenCalledWith(
      "acme/repo",
      "src/math.ts",
      1,
      20,
      "abc123",
    );

    const logRes = await executeReadOnlyTool(
      "get_failing_log_lines",
      { query: "error", tail_lines: 10 },
      ctx,
    );
    expect(logRes.isError).toBe(false);
    expect(logRes.content).toBe("line 2: ERROR TS2322 type mismatch");
  });

  it("returns { isError: true } without throwing on invalid paths, unknown tools, or client errors", async () => {
    const githubClient = createMockClient();
    const ctx = {
      repoFullName: "acme/repo",
      changedFiles: ["src/math.ts"],
      logs: "FAIL",
      githubClient,
    };

    const traversalRes = await executeReadOnlyTool(
      "get_file_snippet",
      { path: "../../etc/passwd", start_line: 1, end_line: 5 },
      ctx,
    );
    expect(traversalRes.isError).toBe(true);
    expect(githubClient.fetchFileSnippet).not.toHaveBeenCalled();

    const outsideRes = await executeReadOnlyTool(
      "get_file_snippet",
      { path: "src/unmodified.ts", start_line: 1, end_line: 5 },
      ctx,
    );
    expect(outsideRes.isError).toBe(true);
    expect(githubClient.fetchFileSnippet).not.toHaveBeenCalled();

    const unknownRes = await executeReadOnlyTool("run_shell", { cmd: "id" }, ctx);
    expect(unknownRes.isError).toBe(true);

    vi.mocked(githubClient.fetchFileSnippet).mockRejectedValueOnce(
      new Error("GitHub 500"),
    );
    const failedFetchRes = await executeReadOnlyTool(
      "get_file_snippet",
      { path: "src/math.ts", start_line: 1, end_line: 5 },
      ctx,
    );
    expect(failedFetchRes.isError).toBe(true);
    expect(failedFetchRes.content).toContain("GitHub 500");
  });
});
