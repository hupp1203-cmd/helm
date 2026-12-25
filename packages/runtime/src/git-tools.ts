import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import type { Tool } from "@helm/core";
import { RiskLevel } from "@helm/core";
import { WorkspaceGuard } from "./workspace-guard.js";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 2 * 1024 * 1024;
const MAX_DIFF_CHARS = 64 * 1024;
const DEFAULT_LOG_LIMIT = 10;
const MAX_LOG_LIMIT = 50;

export interface GitToolOptions {
  guard: WorkspaceGuard;
  workspaceRoot: string;
}

async function runGit(
  args: string[],
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", args, {
    cwd: workspaceRoot,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    signal,
    encoding: "utf-8",
  });
}

function isAbort(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof Error && (err.name === "AbortError" || (err as NodeJS.ErrnoException).code === "ABORT_ERR")) {
    return true;
  }
  return false;
}

function validateRelativeFile(guard: WorkspaceGuard, workspaceRoot: string, rawPath: string): string {
  const resolved = guard.validate(rawPath);
  const rel = path.relative(path.resolve(workspaceRoot), resolved);
  return rel || ".";
}

function parsePorcelainStatus(stdout: string): {
  branch: string;
  ahead: number;
  behind: number;
  staged: string[];
  unstaged: string[];
  untracked: string[];
  clean: boolean;
} {
  let branch = "";
  let ahead = 0;
  let behind = 0;
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith("## ")) {
      const header = line.slice(3);
      const branchPart = header.split("...")[0]?.trim() ?? header;
      branch = branchPart
        .replace(/^(?:No commits yet on|Initial commit on)\s+/i, "")
        .replace(/\s+\[.*\]$/, "")
        .trim();
      const aheadMatch = header.match(/ahead (\d+)/);
      const behindMatch = header.match(/behind (\d+)/);
      if (aheadMatch) ahead = Number.parseInt(aheadMatch[1]!, 10);
      if (behindMatch) behind = Number.parseInt(behindMatch[1]!, 10);
      continue;
    }
    if (line.startsWith("?? ")) {
      untracked.push(line.slice(3));
      continue;
    }
    if (line.length >= 4) {
      const x = line[0]!;
      const y = line[1]!;
      const file = line.slice(3);
      if (x !== " " && x !== "?") staged.push(file);
      if (y !== " " && y !== "?") unstaged.push(file);
    }
  }

  return {
    branch,
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
    clean: staged.length === 0 && unstaged.length === 0 && untracked.length === 0,
  };
}

export function createGitStatusTool(opts: GitToolOptions): Tool {
  return {
    name: "git_status",
    description: "Inspect repository branch, ahead/behind counts, staged, unstaged, and untracked files.",
    riskLevel: RiskLevel.LOW,
    parameters: {
      type: "object",
      properties: {},
    },
    async execute(_args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      try {
        const { stdout } = await runGit(["status", "--porcelain=v1", "-b"], opts.workspaceRoot, signal);
        return JSON.stringify(parsePorcelainStatus(stdout));
      } catch (err) {
        if (isAbort(err, signal)) throw err;
        return `Error: git status failed — ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}

export function createGitDiffTool(opts: GitToolOptions): Tool {
  return {
    name: "git_diff",
    description: "Show git diff for the workspace or a single file (working tree or staged).",
    riskLevel: RiskLevel.LOW,
    parameters: {
      type: "object",
      properties: {
        staged: { type: "boolean", description: "Show staged diff (--cached)" },
        filePath: { type: "string", description: "Optional file path relative to workspace root" },
      },
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      const staged = args.staged === true;
      const rawPath = typeof args.filePath === "string" && args.filePath.trim() ? args.filePath.trim() : undefined;
      const gitArgs = ["diff"];
      if (staged) gitArgs.push("--cached");
      if (rawPath) {
        let rel: string;
        try {
          rel = validateRelativeFile(opts.guard, opts.workspaceRoot, rawPath);
        } catch (err) {
          return `Error: ${err instanceof Error ? err.message : String(err)}`;
        }
        gitArgs.push("--", rel);
      }

      try {
        const { stdout } = await runGit(gitArgs, opts.workspaceRoot, signal);
        const truncated = stdout.length > MAX_DIFF_CHARS;
        const diff = truncated ? stdout.slice(0, MAX_DIFF_CHARS) : stdout;
        return JSON.stringify({
          diff,
          truncated,
          staged,
          ...(rawPath ? { filePath: rawPath } : {}),
        });
      } catch (err) {
        if (isAbort(err, signal)) throw err;
        return `Error: git diff failed — ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}

export function createGitLogTool(opts: GitToolOptions): Tool {
  return {
    name: "git_log",
    description: "Show recent git commit history for the repository or a specific file.",
    riskLevel: RiskLevel.LOW,
    parameters: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: `Number of commits to return (default ${DEFAULT_LOG_LIMIT}, max ${MAX_LOG_LIMIT})`,
        },
        filePath: { type: "string", description: "Optional file path relative to workspace root" },
      },
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      let limit = DEFAULT_LOG_LIMIT;
      if (args.limit !== undefined) {
        const parsed = Number(args.limit);
        if (!Number.isInteger(parsed) || parsed < 1) {
          return "Error: limit must be a positive integer";
        }
        limit = Math.min(parsed, MAX_LOG_LIMIT);
      }

      const rawPath = typeof args.filePath === "string" && args.filePath.trim() ? args.filePath.trim() : undefined;
      const gitArgs = [
        "log",
        `-n`,
        String(limit),
        "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s",
      ];
      if (rawPath) {
        let rel: string;
        try {
          rel = validateRelativeFile(opts.guard, opts.workspaceRoot, rawPath);
        } catch (err) {
          return `Error: ${err instanceof Error ? err.message : String(err)}`;
        }
        gitArgs.push("--", rel);
      }

      try {
        const { stdout } = await runGit(gitArgs, opts.workspaceRoot, signal);
        const commits = stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [hash = "", shortHash = "", author = "", date = "", subject = ""] = line.split("\x1f");
            return { hash, shortHash, author, date, subject };
          });
        return JSON.stringify({ commits });
      } catch (err) {
        if (isAbort(err, signal)) throw err;
        const stderr = typeof (err as { stderr?: unknown })?.stderr === "string"
          ? (err as { stderr: string }).stderr
          : "";
        const msg = err instanceof Error ? err.message : String(err);
        if (/does not have any commits yet/i.test(stderr) || /does not have any commits yet/i.test(msg)) {
          return JSON.stringify({ commits: [] });
        }
        return `Error: git log failed — ${msg}`;
      }
    },
  };
}

export function registerGitTools(
  toolRuntime: { register(tool: Tool): void },
  workspaceRoot: string,
  guard?: WorkspaceGuard,
): void {
  const effectiveGuard = guard ?? new WorkspaceGuard(workspaceRoot);
  const opts: GitToolOptions = { guard: effectiveGuard, workspaceRoot: effectiveGuard.root };
  toolRuntime.register(createGitStatusTool(opts));
  toolRuntime.register(createGitDiffTool(opts));
  toolRuntime.register(createGitLogTool(opts));
}

export const GIT_TOOL_RISK_LEVELS: Record<string, RiskLevel> = {
  git_status: RiskLevel.LOW,
  git_diff: RiskLevel.LOW,
  git_log: RiskLevel.LOW,
};
