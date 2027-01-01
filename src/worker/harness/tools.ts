import path from "node:path/posix";
import { z } from "zod";
import type { GitHubClient } from "./githubClient.js";

export interface AgentToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export const AGENT_TOOLS: AgentToolDefinition[] = [
  {
    name: "get_file_snippet",
    description:
      "Read a line-numbered snippet from a changed file in the pull request.",
    input_schema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Repository-relative POSIX path to the file.",
        },
        start_line: {
          type: "integer",
          minimum: 1,
          description: "1-based start line number.",
        },
        end_line: {
          type: "integer",
          minimum: 1,
          description: "1-based inclusive end line number.",
        },
      },
      required: ["path", "start_line", "end_line"],
      additionalProperties: false,
    },
  },
  {
    name: "get_failing_log_lines",
    description:
      "Read tail lines from the failing CI log, optionally filtered by a case-insensitive substring query.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Optional case-insensitive substring filter.",
        },
        tail_lines: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Number of trailing log lines to return (default 50).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_changed_files",
    description: "List the files changed in the pull request.",
    input_schema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

const LOCKFILE_REGEX =
  /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|Gemfile\.lock|go\.sum|[^/]+\.lock)$/;

const BINARY_OR_MINIFIED_EXT_REGEX =
  /\.(?:png|jpe?g|gif|ico|pdf|wasm|min\.js|min\.css)$/i;

const SHELL_METACHARS_REGEX = /[`$|;&><]/;

function isUnwantedFilePath(filePath: string): boolean {
  return (
    LOCKFILE_REGEX.test(filePath) || BINARY_OR_MINIFIED_EXT_REGEX.test(filePath)
  );
}

export function stripUnwantedDiffSections(rawDiff: string): string {
  if (!rawDiff) return "";

  const sections = rawDiff.split(/(?=^diff --git )/m);
  const kept: string[] = [];

  for (const section of sections) {
    if (!section.trim()) continue;

    if (!section.startsWith("diff --git ")) {
      kept.push(section.trimEnd());
      continue;
    }

    const headerMatch = section.match(
      /^diff --git a\/(.+?) b\/(.+?)(?:\r?\n|$)/,
    );
    const pathA = headerMatch?.[1] ?? "";
    const pathB = headerMatch?.[2] ?? "";

    if (
      isUnwantedFilePath(pathA) ||
      isUnwantedFilePath(pathB) ||
      section.includes("GIT binary patch") ||
      /^Binary files .* differ$/m.test(section)
    ) {
      continue;
    }

    kept.push(section.trimEnd());
  }

  return kept.join("\n");
}

export function truncateToBudget(
  text: string,
  maxChars: number,
  keepTail = false,
): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;

  const marker = "\n...[truncated]\n";
  if (maxChars <= marker.length) {
    return keepTail ? text.slice(-maxChars) : text.slice(0, maxChars);
  }

  const budget = maxChars - marker.length;
  if (keepTail) {
    return `${marker}${text.slice(-budget)}`;
  }
  return `${text.slice(0, budget)}${marker}`;
}

export function validateToolPath(
  filePath: string,
  allowedFiles: string[],
): { ok: true; normalized: string } | { ok: false; reason: string } {
  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    return { ok: false, reason: "Path must be a non-empty string" };
  }
  if (filePath.includes("\0")) {
    return { ok: false, reason: "Path contains null byte" };
  }
  if (filePath.includes("\\")) {
    return { ok: false, reason: "Backslashes are not allowed in path" };
  }
  if (/%2e/i.test(filePath)) {
    return { ok: false, reason: "URL-encoded path traversal is not allowed" };
  }
  if (filePath.startsWith("/")) {
    return { ok: false, reason: "Absolute paths are not allowed" };
  }
  if (/^[a-zA-Z]:/.test(filePath)) {
    return { ok: false, reason: "Windows drive prefixes are not allowed" };
  }
  if (SHELL_METACHARS_REGEX.test(filePath) || /\$\(/.test(filePath)) {
    return { ok: false, reason: "Shell metacharacters are not allowed" };
  }
  if (filePath.split("/").some((seg) => seg === "..")) {
    return { ok: false, reason: "Path traversal segments are not allowed" };
  }

  const normalized = path.posix.normalize(filePath);
  if (
    !normalized ||
    normalized === "." ||
    normalized.startsWith("/") ||
    normalized.split("/").some((seg) => seg === "..")
  ) {
    return { ok: false, reason: "Invalid normalized path" };
  }

  if (allowedFiles.length > 0) {
    const allowedSet = new Set(
      allowedFiles.map((f) => path.posix.normalize(f)),
    );
    if (!allowedSet.has(normalized)) {
      return {
        ok: false,
        reason: `Path "${normalized}" is not in allowed changed files`,
      };
    }
  }

  return { ok: true, normalized };
}

export interface ToolExecutionContext {
  repoFullName: string;
  headSha?: string;
  changedFiles: string[];
  logs: string;
  githubClient: GitHubClient;
  signal?: AbortSignal;
}

const GetFileSnippetInputSchema = z.object({
  path: z.string(),
  start_line: z.coerce.number().int().min(1),
  end_line: z.coerce.number().int().min(1),
});

const GetFailingLogLinesInputSchema = z.object({
  query: z.string().optional(),
  tail_lines: z.coerce.number().int().min(1).max(200).optional(),
});

function toolError(reason: string): { isError: true; content: string } {
  return {
    isError: true,
    content: JSON.stringify({ error: reason }),
  };
}

export async function executeReadOnlyTool(
  name: string,
  input: unknown,
  ctx: ToolExecutionContext,
): Promise<{ isError: boolean; content: string }> {
  try {
    switch (name) {
      case "list_changed_files": {
        return {
          isError: false,
          content: JSON.stringify({ files: ctx.changedFiles }),
        };
      }

      case "get_failing_log_lines": {
        const parsed = GetFailingLogLinesInputSchema.safeParse(input ?? {});
        if (!parsed.success) {
          return toolError("Invalid arguments for get_failing_log_lines");
        }
        const tailLines = parsed.data.tail_lines ?? 50;
        const query = parsed.data.query?.trim().toLowerCase();
        let lines = ctx.logs.split(/\r?\n/);
        if (query) {
          lines = lines.filter((line) => line.toLowerCase().includes(query));
        }
        const selected = lines.slice(-tailLines).join("\n");
        return {
          isError: false,
          content: truncateToBudget(selected, 4_000, true),
        };
      }

      case "get_file_snippet": {
        const parsed = GetFileSnippetInputSchema.safeParse(input);
        if (!parsed.success) {
          return toolError("Invalid arguments for get_file_snippet");
        }
        const validation = validateToolPath(
          parsed.data.path,
          ctx.changedFiles,
        );
        if (!validation.ok) {
          return toolError(validation.reason);
        }

        const startLine = parsed.data.start_line;
        const endLine = Math.min(
          Math.max(startLine, parsed.data.end_line),
          startLine + 199,
        );

        const snippet =
          ctx.signal !== undefined
            ? await ctx.githubClient.fetchFileSnippet(
                ctx.repoFullName,
                validation.normalized,
                startLine,
                endLine,
                ctx.headSha,
                ctx.signal,
              )
            : await ctx.githubClient.fetchFileSnippet(
                ctx.repoFullName,
                validation.normalized,
                startLine,
                endLine,
                ctx.headSha,
              );
        return {
          isError: false,
          content: truncateToBudget(snippet, 6_000),
        };
      }

      default:
        return toolError(`Unknown tool: ${name}`);
    }
  } catch (err) {
    return toolError(
      err instanceof Error ? err.message : "Tool execution failed",
    );
  }
}
