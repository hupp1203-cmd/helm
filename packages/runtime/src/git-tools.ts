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

// ── Safety validators for write git tools ──────────────────────────────────

const FORBIDDEN_BRANCH_CHARS_RE = /[\x00-\x1f\x7f~^:?*[\\]/;
const FORBIDDEN_STARTPOINT_CHARS_RE = /[\x00-\x1f\x7f:?*[\\]/;

/**
 * Validate a git branch name against ref-format and flag-injection rules.
 * Returns null if valid, or a human-readable error message if invalid.
 */
export function validateBranchName(name: string): string | null {
  if (!name || name.trim().length === 0) {
    return "branch name is required";
  }
  if (name !== name.trim() || /\s/.test(name)) {
    return "branch name cannot contain whitespace";
  }
  if (name.startsWith("-")) {
    return "branch name cannot start with '-'";
  }
  if (name.startsWith("/") || name.endsWith("/") || name.includes("//")) {
    return "branch name cannot start or end with '/' or contain '//'";
  }
  if (name.startsWith(".") || name.endsWith(".") || name.includes("/.")) {
    return "branch name cannot start or end with '.' or contain '/.'";
  }
  if (name.includes("..")) {
    return "branch name cannot contain '..'";
  }
  if (name === "@" || name.includes("@{")) {
    return "branch name cannot be '@' or contain '@{'";
  }
  if (FORBIDDEN_BRANCH_CHARS_RE.test(name)) {
    return "branch name contains forbidden characters";
  }
  if (name.endsWith(".lock") || name.split("/").some((seg) => seg.endsWith(".lock"))) {
    return "branch name cannot end with '.lock'";
  }
  return null;
}

function validateStartPoint(ref: string): string | null {
  if (!ref || ref.trim().length === 0) {
    return "startPoint cannot be empty";
  }
  if (ref !== ref.trim() || /\s/.test(ref)) {
    return "startPoint cannot contain whitespace";
  }
  if (ref.startsWith("-")) {
    return "startPoint cannot start with '-'";
  }
  if (ref.includes("..") || ref.includes("@{") || FORBIDDEN_STARTPOINT_CHARS_RE.test(ref)) {
    return "startPoint contains forbidden characters";
  }
  if (ref.endsWith(".lock")) {
    return "startPoint cannot end with '.lock'";
  }
  return null;
}

/**
 * Detect sensitive files that should not be staged or committed without explicit opt-in.
 */
export function isSensitivePath(filePath: string): boolean {
  let norm = filePath.split(path.sep).join("/");
  while (norm.startsWith("./")) norm = norm.slice(2);
  while (norm.startsWith("/")) norm = norm.slice(1);
  if (!norm) return false;

  const lower = norm.toLowerCase();
  const base = path.posix.basename(lower);

  if (
    (base === ".env" || base.startsWith(".env.")) &&
    base !== ".env.example" &&
    base !== ".env.sample"
  ) {
    return true;
  }
  if (base.endsWith(".pem") || base.endsWith(".key")) {
    return true;
  }
  if (base === "id_rsa" || base === "id_ed25519") {
    return true;
  }
  if (base === "credentials.json") {
    return true;
  }
  if (lower.includes("secret")) {
    return true;
  }
  return false;
}

function parsePorcelainZ(stdout: string): Array<{ x: string; y: string; path: string }> {
  const tokens = stdout.split("\0");
  const entries: Array<{ x: string; y: string; path: string }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const x = entry[0]!;
    const y = entry[1]!;
    const filePath = entry.slice(3);
    entries.push({ x, y, path: filePath });
    // Rename/copy entries emit a second NUL-terminated source path immediately after
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i++;
    }
  }
  return entries;
}

function gitErrorDetail(err: unknown): string {
  const stderr =
    typeof (err as { stderr?: unknown })?.stderr === "string"
      ? (err as { stderr: string }).stderr.trim()
      : "";
  if (stderr) return stderr;
  return err instanceof Error ? err.message : String(err);
}

// ── Write git tools ────────────────────────────────────────────────────────

export function createGitBranchTool(opts: GitToolOptions): Tool {
  return {
    name: "git_branch",
    description:
      "List, create, or checkout git branches safely (strict branch-name validation, no force flags).",
    riskLevel: RiskLevel.MEDIUM,
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "create", "checkout"],
          description: "Branch action: list (default), create, or checkout",
        },
        name: {
          type: "string",
          description: "Branch name (required for create and checkout)",
        },
        startPoint: {
          type: "string",
          description: "Optional starting ref/commit when creating a branch",
        },
      },
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      const action = args.action !== undefined ? String(args.action) : "list";
      if (action !== "list" && action !== "create" && action !== "checkout") {
        return 'Error: action must be one of "list", "create", or "checkout"';
      }

      if (action === "list") {
        try {
          const { stdout } = await runGit(
            ["branch", "--format=%(HEAD)\x1f%(refname:short)\x1f%(objectname:short)"],
            opts.workspaceRoot,
            signal,
          );
          const branches = stdout
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => {
              const [head = "", name = "", commit = ""] = line.split("\x1f");
              return { name, current: head === "*", commit };
            });
          const current = branches.find((b) => b.current)?.name ?? null;
          return JSON.stringify({ action: "list", current, branches });
        } catch (err) {
          if (isAbort(err, signal)) throw err;
          return `Error: git branch list failed — ${gitErrorDetail(err)}`;
        }
      }

      const name = typeof args.name === "string" ? args.name : "";
      const nameErr = validateBranchName(name);
      if (nameErr) {
        return `Error: invalid branch name — ${nameErr}`;
      }

      if (action === "create") {
        const gitArgs = ["branch", name];
        let startPoint: string | undefined;
        if (args.startPoint !== undefined && String(args.startPoint).length > 0) {
          startPoint = String(args.startPoint);
          const spErr = validateStartPoint(startPoint);
          if (spErr) {
            return `Error: invalid startPoint — ${spErr}`;
          }
          gitArgs.push(startPoint);
        }
        try {
          await runGit(gitArgs, opts.workspaceRoot, signal);
          return JSON.stringify({
            action: "create",
            branch: name,
            ...(startPoint ? { startPoint } : {}),
            created: true,
          });
        } catch (err) {
          if (isAbort(err, signal)) throw err;
          return `Error: git branch create failed — ${gitErrorDetail(err)}`;
        }
      }

      // action === "checkout"
      try {
        await runGit(["checkout", name], opts.workspaceRoot, signal);
        return JSON.stringify({
          action: "checkout",
          branch: name,
          checkedOut: true,
        });
      } catch (err) {
        if (isAbort(err, signal)) throw err;
        return `Error: git branch checkout failed — ${gitErrorDetail(err)}`;
      }
    },
  };
}

export function createGitStageTool(opts: GitToolOptions): Tool {
  return {
    name: "git_stage",
    description:
      "Stage workspace files for commit. Validates paths within the workspace and blocks sensitive files (.env, *.pem, *.key, id_rsa, id_ed25519, credentials.json, *secret*) unless allowSensitive is true.",
    riskLevel: RiskLevel.MEDIUM,
    parameters: {
      type: "object",
      properties: {
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Workspace-relative file paths to stage",
        },
        all: {
          type: "boolean",
          description: "Stage all working tree changes (git add -A)",
        },
        allowSensitive: {
          type: "boolean",
          description: "Override sensitive file guard (default false)",
        },
      },
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      const stageAll = args.all === true;
      const allowSensitive = args.allowSensitive === true;
      const rawPaths = args.paths;

      if (!stageAll && rawPaths === undefined) {
        return "Error: specify either non-empty paths or all: true";
      }

      const relPaths: string[] = [];
      if (!stageAll) {
        if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
          return "Error: paths must be a non-empty array of file paths";
        }
        for (let i = 0; i < rawPaths.length; i++) {
          const item = rawPaths[i];
          if (typeof item !== "string" || item.trim().length === 0) {
            return `Error: paths[${i}] must be a non-empty string`;
          }
          try {
            relPaths.push(validateRelativeFile(opts.guard, opts.workspaceRoot, item));
          } catch (err) {
            return `Error: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
      }

      try {
        if (!allowSensitive) {
          const sensitiveHits = new Set<string>();
          for (const rel of relPaths) {
            if (isSensitivePath(rel)) {
              sensitiveHits.add(rel);
            }
          }

          // Inspect candidate files in working tree (catches `all: true` and directory paths like `.`)
          const statusArgs = stageAll
            ? ["status", "--porcelain=v1", "-z", "-uall"]
            : ["status", "--porcelain=v1", "-z", "-uall", "--", ...relPaths];
          const { stdout: statusOut } = await runGit(statusArgs, opts.workspaceRoot, signal);
          for (const entry of parsePorcelainZ(statusOut)) {
            // Unstaged change or untracked file that `git add` would stage
            if (entry.y !== " " && isSensitivePath(entry.path)) {
              sensitiveHits.add(entry.path);
            }
          }

          if (sensitiveHits.size > 0) {
            const list = [...sensitiveHits].sort().join(", ");
            return `Error: refusing to stage sensitive file(s): ${list}. Pass allowSensitive: true to override.`;
          }
        }

        const addArgs = stageAll ? ["add", "-A"] : ["add", "--", ...relPaths];
        await runGit(addArgs, opts.workspaceRoot, signal);

        const { stdout: stagedOut } = await runGit(
          ["diff", "--cached", "--name-only", "-z"],
          opts.workspaceRoot,
          signal,
        );
        const staged = stagedOut.split("\0").filter(Boolean);
        return JSON.stringify({
          staged,
          ...(stageAll ? { all: true } : { paths: relPaths }),
        });
      } catch (err) {
        if (isAbort(err, signal)) throw err;
        return `Error: git stage failed — ${gitErrorDetail(err)}`;
      }
    },
  };
}

export function createGitCommitTool(opts: GitToolOptions): Tool {
  return {
    name: "git_commit",
    description:
      "Commit currently staged changes with a non-empty message. Refuses to commit staged sensitive files unless allowSensitive is true. Never bypasses git hooks.",
    riskLevel: RiskLevel.HIGH,
    parameters: {
      type: "object",
      properties: {
        message: {
          type: "string",
          description: "Commit message (non-empty)",
        },
        allowSensitive: {
          type: "boolean",
          description: "Override sensitive file guard for staged files (default false)",
        },
      },
      required: ["message"],
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      const message = typeof args.message === "string" ? args.message : "";
      if (!message.trim()) {
        return "Error: commit message is required";
      }
      const allowSensitive = args.allowSensitive === true;

      try {
        const { stdout: stagedOut } = await runGit(
          ["diff", "--cached", "--name-only", "-z"],
          opts.workspaceRoot,
          signal,
        );
        const stagedFiles = stagedOut.split("\0").filter(Boolean);
        if (stagedFiles.length === 0) {
          return "Error: nothing staged to commit";
        }

        if (!allowSensitive) {
          const blocked = stagedFiles.filter((f) => isSensitivePath(f));
          if (blocked.length > 0) {
            return `Error: refusing to commit sensitive file(s): ${blocked.join(", ")}. Unstage them or pass allowSensitive: true.`;
          }
        }

        await runGit(["commit", "-m", message], opts.workspaceRoot, signal);
        const { stdout: headOut } = await runGit(["rev-parse", "HEAD"], opts.workspaceRoot, signal);
        const hash = headOut.trim();

        return JSON.stringify({
          committed: true,
          hash,
          shortHash: hash.slice(0, 7),
          message: message.trim(),
          files: stagedFiles,
        });
      } catch (err) {
        if (isAbort(err, signal)) throw err;
        return `Error: git commit failed — ${gitErrorDetail(err)}`;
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
  toolRuntime.register(createGitBranchTool(opts));
  toolRuntime.register(createGitStageTool(opts));
  toolRuntime.register(createGitCommitTool(opts));
}

export const GIT_TOOL_RISK_LEVELS: Record<string, RiskLevel> = {
  git_status: RiskLevel.LOW,
  git_diff: RiskLevel.LOW,
  git_log: RiskLevel.LOW,
  git_branch: RiskLevel.MEDIUM,
  git_stage: RiskLevel.MEDIUM,
  git_commit: RiskLevel.HIGH,
};
