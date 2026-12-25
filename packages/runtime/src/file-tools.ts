import * as fs from "node:fs";
import * as path from "node:path";
import type { Tool } from "@helm/core";
import { RiskLevel } from "@helm/core";
import { WorkspaceGuard } from "./workspace-guard.js";

// ── Constants & Helpers ───────────────────────────────────────────────────

const BINARY_CHECK_BYTES = 4096;
const MAX_READ_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_GLOB_DEPTH = 32;
const MAX_GLOB_RESULTS = 5000;
const DEFAULT_IGNORED_DIRS = new Set([".git", "node_modules"]);
const GREP_IGNORED_DIRS = new Set([".git", "node_modules", "dist"]);

function makeAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  const message =
    typeof reason === "string" && reason.length > 0
      ? reason
      : reason instanceof Error && reason.message.length > 0
        ? reason.message
        : "The operation was aborted";
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw makeAbortError(signal);
  }
}

function isBinary(filePath: string): boolean {
  const buf = Buffer.alloc(BINARY_CHECK_BYTES);
  const fd = fs.openSync(filePath, "r");
  try {
    const bytesRead = fs.readSync(fd, buf, 0, BINARY_CHECK_BYTES, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

function formatDirEntry(
  entry: fs.Dirent,
  dirPath: string,
): { name: string; type: "file" | "directory" | "symlink"; size: number } {
  try {
    if (entry.isSymbolicLink()) {
      return { name: entry.name, type: "symlink", size: 0 };
    } else if (entry.isDirectory()) {
      return { name: entry.name, type: "directory", size: 0 };
    } else if (entry.isFile()) {
      const stat = fs.statSync(path.join(dirPath, entry.name));
      return { name: entry.name, type: "file", size: stat.size };
    }
  } catch {
    return { name: entry.name, type: "file", size: 0 };
  }
  return { name: entry.name, type: "file", size: 0 };
}

// ── Glob ──────────────────────────────────────────────────────────────────

function matchGlob(pattern: string, entryName: string): boolean {
  return minimatch(entryName, pattern);
}

function minimatch(name: string, pattern: string): boolean {
  // Collapse consecutive "**" runs to avoid nested wildcard ReDoS
  const collapsed = pattern.replace(/\*{2,}/g, "**");
  let regexStr = "";
  let i = 0;
  while (i < collapsed.length) {
    const ch = collapsed[i]!;
    if (ch === "*") {
      if (collapsed[i + 1] === "*") {
        regexStr += ".*";
        i += 2;
        if (collapsed[i] === "/") i++;
      } else {
        regexStr += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
      i++;
    } else if (ch === "[") {
      const end = collapsed.indexOf("]", i + 1);
      if (end === -1) {
        regexStr += "\\[";
        i++;
      } else {
        let cls = collapsed.slice(i + 1, end);
        if (cls.startsWith("!")) {
          cls = "^" + cls.slice(1);
        }
        regexStr += `[${cls}]`;
        i = end + 1;
      }
    } else if ("(){}^$|.+\\".includes(ch)) {
      regexStr += "\\" + ch;
      i++;
    } else {
      regexStr += ch;
      i++;
    }
  }
  try {
    return new RegExp(`^${regexStr}$`).test(name);
  } catch {
    return false;
  }
}

interface GlobContext {
  guard: WorkspaceGuard;
  visitedDirs: Set<string>;
  results: Set<string>;
  ignoredDirs: Set<string>;
  signal?: AbortSignal;
}

function globWalk(
  baseDir: string,
  segments: string[],
  depth: number,
  ctx: GlobContext,
): void {
  throwIfAborted(ctx.signal);
  if (depth > MAX_GLOB_DEPTH || ctx.results.size >= MAX_GLOB_RESULTS) {
    return;
  }

  let realDir: string;
  try {
    realDir = fs.realpathSync(baseDir);
    ctx.guard.validate(baseDir);
  } catch {
    return;
  }

  // Only guard against revisiting when traversing recursively ("**" patterns).
  const isRecursive = segments[0] === "**";
  const visitKey = `${realDir}|${segments.join("/")}`;
  if (ctx.visitedDirs.has(visitKey)) {
    return;
  }
  ctx.visitedDirs.add(visitKey);

  if (segments.length === 0) {
    ctx.results.add(baseDir);
    return;
  }

  const [head, ...tail] = segments;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return;
  }

  if (head === "**") {
    // When "**" is the last segment, match regular files AND directories here,
    // and recurse into subdirectories.
    if (tail.length === 0) {
      for (const entry of entries) {
        if (ctx.results.size >= MAX_GLOB_RESULTS) break;
        throwIfAborted(ctx.signal);
        if (ctx.ignoredDirs.has(entry.name)) continue;
        const fullPath = path.join(baseDir, entry.name);
        try {
          ctx.guard.validate(fullPath);
        } catch {
          continue;
        }
        ctx.results.add(fullPath);
        if (entry.isDirectory() || entry.isSymbolicLink()) {
          try {
            const stat = fs.statSync(fullPath);
            if (stat.isDirectory()) {
              globWalk(fullPath, segments, depth + 1, ctx);
            }
          } catch {
            // skip broken symlink or inaccessible dir
          }
        }
      }
      return;
    }

    // Zero-segment match for "**"
    globWalk(baseDir, tail, depth, ctx);

    // One-or-more segment match
    for (const entry of entries) {
      if (ctx.results.size >= MAX_GLOB_RESULTS) break;
      throwIfAborted(ctx.signal);
      if (ctx.ignoredDirs.has(entry.name)) continue;
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        const subPath = path.join(baseDir, entry.name);
        try {
          ctx.guard.validate(subPath);
          const stat = fs.statSync(subPath);
          if (stat.isDirectory()) {
            globWalk(subPath, segments, depth + 1, ctx);
          }
        } catch {
          // skip escaping symlink or inaccessible entry
        }
      }
    }
    return;
  }

  // Match current level
  for (const entry of entries) {
    if (ctx.results.size >= MAX_GLOB_RESULTS) break;
    throwIfAborted(ctx.signal);
    if (isRecursive && ctx.ignoredDirs.has(entry.name)) continue;
    if (matchGlob(head, entry.name)) {
      const fullPath = path.join(baseDir, entry.name);
      try {
        ctx.guard.validate(fullPath);
      } catch {
        continue;
      }
      if (tail.length === 0) {
        ctx.results.add(fullPath);
      } else if (entry.isDirectory() || entry.isSymbolicLink()) {
        if (ctx.ignoredDirs.has(entry.name)) continue;
        try {
          const stat = fs.statSync(fullPath);
          if (stat.isDirectory()) {
            globWalk(fullPath, tail, depth + 1, ctx);
          }
        } catch {
          // skip inaccessible
        }
      }
    }
  }
}

function runGlob(
  pattern: string,
  baseDir: string,
  guard: WorkspaceGuard,
  includeIgnored: boolean,
  signal?: AbortSignal,
): string[] {
  const segments = pattern
    .split("/")
    .filter((s): s is string => s.length > 0)
    // Collapse consecutive "**" segments to prevent exponential recursion
    .filter((s, i, arr) => !(s === "**" && arr[i - 1] === "**"));

  const ignoredDirs = new Set<string>();
  if (!includeIgnored) {
    for (const dir of DEFAULT_IGNORED_DIRS) {
      if (!segments.includes(dir)) {
        ignoredDirs.add(dir);
      }
    }
  }

  const ctx: GlobContext = {
    guard,
    visitedDirs: new Set(),
    results: new Set(),
    ignoredDirs,
    signal,
  };
  globWalk(baseDir, segments.length > 0 ? segments : [], 0, ctx);
  return [...ctx.results].sort();
}

// ── Tool factories ────────────────────────────────────────────────────────

export interface FileToolOptions {
  guard: WorkspaceGuard;
}

export function createReadTool(opts: FileToolOptions): Tool {
  return {
    name: "read",
    description:
      "Read a file from the workspace. Supports offset and limit for partial reads.",
    riskLevel: RiskLevel.LOW,
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Path to the file to read" },
        offset: {
          type: "number",
          description: "Line number to start reading from (1-indexed)",
        },
        limit: {
          type: "number",
          description: "Maximum number of lines to read",
        },
      },
      required: ["filePath"],
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      throwIfAborted(signal);
      const rawPath = String(args.filePath ?? "");
      if (!rawPath) return "Error: filePath is required";

      let offset = 0;
      if (args.offset !== undefined) {
        const parsed = Number(args.offset);
        if (!Number.isInteger(parsed) || parsed < 1) {
          return "Error: offset must be a positive integer";
        }
        offset = parsed - 1;
      }

      let limit: number | undefined;
      if (args.limit !== undefined) {
        const parsed = Number(args.limit);
        if (!Number.isInteger(parsed) || parsed < 0) {
          return "Error: limit must be a non-negative integer";
        }
        limit = parsed;
      }

      let resolved: string;
      try {
        resolved = opts.guard.validate(rawPath);
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      try {
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) {
          return `Error: "${rawPath}" is not a file`;
        }
        if (stat.size > MAX_READ_BYTES) {
          return `Error: "${rawPath}" is too large (${stat.size} bytes, max ${MAX_READ_BYTES} bytes). Use grep or shell commands to inspect portions.`;
        }
        if (isBinary(resolved)) {
          return `Error: "${rawPath}" appears to be a binary file and cannot be read`;
        }

        const content = fs.readFileSync(resolved, "utf-8");
        if (content.length === 0) {
          return JSON.stringify({
            content: "",
            totalLines: 0,
            path: rawPath,
          });
        }

        const lines = content.split("\n");
        const totalLines = lines.length;
        const effectiveLimit = limit ?? totalLines;
        const sliced = lines.slice(offset, offset + effectiveLimit).join("\n");

        return JSON.stringify({
          content: sliced,
          totalLines,
          path: rawPath,
        });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
          return `Error: file not found: "${rawPath}"`;
        }
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}

export function createWriteTool(opts: FileToolOptions): Tool {
  return {
    name: "write",
    description: "Create or overwrite a file in the workspace.",
    riskLevel: RiskLevel.HIGH,
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Path to the file to write" },
        content: { type: "string", description: "Content to write" },
      },
      required: ["filePath", "content"],
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      throwIfAborted(signal);
      const rawPath = String(args.filePath ?? "");
      if (!rawPath) return "Error: filePath is required";
      if (args.content === undefined || args.content === null) {
        return "Error: content is required";
      }
      const content = String(args.content);

      let resolved: string;
      try {
        resolved = opts.guard.validate(rawPath);
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      // Reject directories
      try {
        const stat = fs.statSync(resolved);
        if (stat.isDirectory()) {
          return `Error: "${rawPath}" is a directory, not a file`;
        }
      } catch {
        // doesn't exist — that's fine
      }

      try {
        // Auto-create parent directories
        const dir = path.dirname(resolved);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(resolved, content, "utf-8");
        const bytesWritten = Buffer.byteLength(content, "utf-8");
        return JSON.stringify({ path: rawPath, bytesWritten });
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}

export function createEditTool(opts: FileToolOptions): Tool {
  return {
    name: "edit",
    description:
      "Find and replace text in an existing file. oldString must match exactly (whitespace-sensitive).",
    riskLevel: RiskLevel.HIGH,
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Path to the file to edit" },
        oldString: { type: "string", description: "Exact string to find" },
        newString: { type: "string", description: "Replacement string" },
        replaceAll: {
          type: "boolean",
          description: "Replace all occurrences (default false)",
        },
      },
      required: ["filePath", "oldString", "newString"],
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      throwIfAborted(signal);
      const rawPath = String(args.filePath ?? "");
      const oldString = String(args.oldString ?? "");
      if (!rawPath) return "Error: filePath is required";
      if (!oldString) return "Error: oldString is required";
      if (args.newString === undefined || args.newString === null) {
        return "Error: newString is required";
      }
      const newString = String(args.newString);
      const replaceAll = args.replaceAll === true;

      let resolved: string;
      try {
        resolved = opts.guard.validate(rawPath);
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      let content: string;
      try {
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) {
          return `Error: "${rawPath}" is not a file`;
        }
        if (stat.size > MAX_READ_BYTES) {
          return `Error: "${rawPath}" is too large (${stat.size} bytes, max ${MAX_READ_BYTES} bytes)`;
        }
        if (isBinary(resolved)) {
          return `Error: "${rawPath}" appears to be a binary file and cannot be edited`;
        }
        content = fs.readFileSync(resolved, "utf-8");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
          return `Error: file not found: "${rawPath}"`;
        }
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      if (!content.includes(oldString)) {
        return `Error: string not found in "${rawPath}"`;
      }

      const count = content.split(oldString).length - 1;

      if (count > 1 && !replaceAll) {
        return `Error: found ${count} matches for oldString in "${rawPath}". Use replaceAll: true to replace all, or make oldString more specific.`;
      }

      // Use replacer callback so `$&`, `$$`, `$'`, and `` $` `` stay literal
      const replaced = content.replaceAll(oldString, () => newString);

      try {
        fs.writeFileSync(resolved, replaced, "utf-8");
        return JSON.stringify({
          path: rawPath,
          replaced: true,
          matchCount: replaceAll ? count : 1,
        });
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}

export function createLsTool(opts: FileToolOptions): Tool {
  return {
    name: "ls",
    description: "List directory contents. Defaults to workspace root.",
    riskLevel: RiskLevel.LOW,
    parameters: {
      type: "object",
      properties: {
        dirPath: {
          type: "string",
          description: "Directory path (defaults to workspace root)",
        },
      },
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      throwIfAborted(signal);
      const rawPath =
        args.dirPath !== undefined ? String(args.dirPath) : ".";

      let resolved: string;
      try {
        resolved = opts.guard.validate(rawPath);
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      try {
        const stat = fs.statSync(resolved);
        if (!stat.isDirectory()) {
          return `Error: "${rawPath}" is not a directory`;
        }
      } catch {
        return `Error: directory not found: "${rawPath}"`;
      }

      try {
        const entries = fs.readdirSync(resolved, { withFileTypes: true });
        const results = entries
          .map((e) => formatDirEntry(e, resolved))
          .sort((a, b) => {
            if (a.type === "directory" && b.type !== "directory") return -1;
            if (a.type !== "directory" && b.type === "directory") return 1;
            return a.name.localeCompare(b.name);
          });
        return JSON.stringify({ entries: results, path: rawPath });
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}

export function createGlobTool(opts: FileToolOptions): Tool {
  return {
    name: "glob",
    description: "Find files matching a glob pattern in the workspace.",
    riskLevel: RiskLevel.LOW,
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern (e.g., **/*.ts)" },
        dirPath: {
          type: "string",
          description: "Directory to search from (defaults to workspace root)",
        },
        includeIgnored: {
          type: "boolean",
          description: "Include .git and node_modules directories (default false)",
        },
      },
      required: ["pattern"],
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      throwIfAborted(signal);
      const pattern = String(args.pattern ?? "");
      const rawDir =
        args.dirPath !== undefined ? String(args.dirPath) : ".";
      const includeIgnored = args.includeIgnored === true;

      if (!pattern) return "Error: pattern is required";

      let resolvedDir: string;
      try {
        resolvedDir = opts.guard.validate(rawDir);
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      try {
        const matches = runGlob(pattern, resolvedDir, opts.guard, includeIgnored, signal);
        const relativeMatches = matches.map((m) =>
          path.relative(opts.guard.root, m),
        );
        return JSON.stringify({
          matches: relativeMatches,
          pattern,
          count: relativeMatches.length,
        });
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
          throw err;
        }
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}

export interface GrepMatch {
  file: string;
  line: number;
  text: string;
  contextBefore?: string[];
  contextAfter?: string[];
}

export function createGrepTool(opts: FileToolOptions): Tool {
  return {
    name: "grep",
    description:
      "Search for a regex or literal string across files in the workspace.",
    riskLevel: RiskLevel.LOW,
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Regular expression or literal string to search for",
        },
        dirPath: {
          type: "string",
          description: "Directory to search from (defaults to workspace root)",
        },
        glob: {
          type: "string",
          description: "Optional filename glob filter (e.g., *.ts)",
        },
        caseInsensitive: {
          type: "boolean",
          description: "Case-insensitive search (default false)",
        },
        literal: {
          type: "boolean",
          description: "Treat pattern as a literal string (default false)",
        },
        maxResults: {
          type: "number",
          description: "Maximum number of matches to return (default 100, max 500)",
        },
        contextLines: {
          type: "number",
          description: "Number of context lines before and after each match (default 0, max 5)",
        },
      },
      required: ["pattern"],
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      throwIfAborted(signal);
      const pattern = String(args.pattern ?? "");
      if (!pattern) return "Error: pattern is required";

      const rawDir = args.dirPath !== undefined ? String(args.dirPath) : ".";
      const fileGlob = args.glob !== undefined ? String(args.glob) : undefined;
      const caseInsensitive = args.caseInsensitive === true;
      const literal = args.literal === true;

      let maxResults = 100;
      if (args.maxResults !== undefined) {
        const parsed = Number(args.maxResults);
        if (!Number.isInteger(parsed) || parsed < 1) {
          return "Error: maxResults must be a positive integer";
        }
        maxResults = Math.min(parsed, 500);
      }

      let contextLines = 0;
      if (args.contextLines !== undefined) {
        const parsed = Number(args.contextLines);
        if (!Number.isInteger(parsed) || parsed < 0) {
          return "Error: contextLines must be a non-negative integer";
        }
        contextLines = Math.min(parsed, 5);
      }

      let matcher: RegExp;
      try {
        const source = literal
          ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          : pattern;
        matcher = new RegExp(source, caseInsensitive ? "i" : "");
      } catch (err) {
        return `Error: invalid regex pattern — ${err instanceof Error ? err.message : String(err)}`;
      }

      let resolvedDir: string;
      try {
        resolvedDir = opts.guard.validate(rawDir);
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      let rootStat: fs.Stats;
      try {
        rootStat = fs.statSync(resolvedDir);
      } catch {
        return `Error: path not found: "${rawDir}"`;
      }

      const matches: GrepMatch[] = [];
      let truncated = false;
      const visitedDirs = new Set<string>();

      const searchFile = (filePath: string) => {
        if (truncated) return;
        throwIfAborted(signal);
        try {
          opts.guard.validate(filePath);
          const stat = fs.statSync(filePath);
          if (!stat.isFile() || stat.size > MAX_GREP_FILE_BYTES) return;
          if (isBinary(filePath)) return;
          const content = fs.readFileSync(filePath, "utf-8");
          const lines = content.split("\n");
          const relPath = path.relative(opts.guard.root, filePath);

          for (let i = 0; i < lines.length; i++) {
            const line = lines[i]!;
            if (matcher.test(line)) {
              if (matches.length >= maxResults) {
                truncated = true;
                return;
              }
              const entry: GrepMatch = {
                file: relPath,
                line: i + 1,
                text: line,
              };
              if (contextLines > 0) {
                entry.contextBefore = lines.slice(Math.max(0, i - contextLines), i);
                entry.contextAfter = lines.slice(i + 1, Math.min(lines.length, i + 1 + contextLines));
              }
              matches.push(entry);
            }
          }
        } catch (err) {
          if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
            throw err;
          }
          // skip unreadable files
        }
      };

      const walk = (dir: string, depth: number) => {
        if (truncated || depth > MAX_GLOB_DEPTH) return;
        throwIfAborted(signal);

        let realDir: string;
        try {
          opts.guard.validate(dir);
          realDir = fs.realpathSync(dir);
        } catch {
          return;
        }
        if (visitedDirs.has(realDir)) return;
        visitedDirs.add(realDir);

        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
            a.name.localeCompare(b.name),
          );
        } catch {
          return;
        }

        for (const entry of entries) {
          if (truncated) return;
          throwIfAborted(signal);
          if (GREP_IGNORED_DIRS.has(entry.name)) continue;

          const fullPath = path.join(dir, entry.name);
          try {
            opts.guard.validate(fullPath);
            const stat = fs.statSync(fullPath);
            if (stat.isDirectory()) {
              walk(fullPath, depth + 1);
            } else if (stat.isFile()) {
              if (fileGlob && !matchGlob(fileGlob, entry.name)) continue;
              searchFile(fullPath);
            }
          } catch (err) {
            if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
              throw err;
            }
            // skip inaccessible or escaping entries
          }
        }
      };

      if (rootStat.isFile()) {
        searchFile(resolvedDir);
      } else if (rootStat.isDirectory()) {
        walk(resolvedDir, 0);
      } else {
        return `Error: "${rawDir}" is not a file or directory`;
      }

      return JSON.stringify({
        pattern,
        matches,
        count: matches.length,
        truncated,
      });
    },
  };
}

// ── Multi-edit (atomic batch edit) ────────────────────────────────────────

export function createMultiEditTool(opts: FileToolOptions): Tool {
  return {
    name: "multi_edit",
    description:
      "Apply multiple exact string replacements to a single file atomically. If any edit fails, the file is left unchanged.",
    riskLevel: RiskLevel.HIGH,
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Path to the file to edit" },
        edits: {
          type: "array",
          description: "Ordered list of edits to apply in memory before writing once",
          items: {
            type: "object",
            properties: {
              oldString: { type: "string", description: "Exact text to replace" },
              newString: { type: "string", description: "Replacement text" },
              replaceAll: {
                type: "boolean",
                description: "Replace all occurrences (default: false; requires unique match)",
              },
            },
            required: ["oldString", "newString"],
          },
        },
      },
      required: ["filePath", "edits"],
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      throwIfAborted(signal);
      const rawPath = String(args.filePath ?? "");
      if (!rawPath) return "Error: filePath is required";
      if (!Array.isArray(args.edits) || args.edits.length === 0) {
        return "Error: edits must be a non-empty array";
      }

      let resolved: string;
      try {
        resolved = opts.guard.validate(rawPath);
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      let content: string;
      try {
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) {
          return `Error: "${rawPath}" is not a file`;
        }
        if (stat.size > MAX_READ_BYTES) {
          return `Error: "${rawPath}" is too large (${stat.size} bytes, max ${MAX_READ_BYTES} bytes)`;
        }
        if (isBinary(resolved)) {
          return `Error: "${rawPath}" appears to be a binary file and cannot be edited`;
        }
        content = fs.readFileSync(resolved, "utf-8");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
          return `Error: file not found: "${rawPath}"`;
        }
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      let next = content;
      let totalReplacements = 0;

      for (let i = 0; i < args.edits.length; i++) {
        throwIfAborted(signal);
        const rawEdit = args.edits[i];
        if (!rawEdit || typeof rawEdit !== "object" || Array.isArray(rawEdit)) {
          return `Error: edit[${i}] must be an object`;
        }
        const edit = rawEdit as Record<string, unknown>;
        if (typeof edit.oldString !== "string" || edit.oldString.length === 0) {
          return `Error: edit[${i}].oldString must be a non-empty string`;
        }
        if (typeof edit.newString !== "string") {
          return `Error: edit[${i}].newString must be a string`;
        }
        const replaceAll = edit.replaceAll === true;
        const firstIdx = next.indexOf(edit.oldString);
        if (firstIdx === -1) {
          return `Error: edit[${i}] oldString not found in "${rawPath}" (no changes written)`;
        }
        if (replaceAll) {
          const parts = next.split(edit.oldString);
          totalReplacements += parts.length - 1;
          next = parts.join(edit.newString);
        } else {
          const secondIdx = next.indexOf(edit.oldString, firstIdx + edit.oldString.length);
          if (secondIdx !== -1) {
            return `Error: edit[${i}] oldString matches multiple locations in "${rawPath}"; pass replaceAll: true or provide more context (no changes written)`;
          }
          totalReplacements += 1;
          next =
            next.slice(0, firstIdx) +
            edit.newString +
            next.slice(firstIdx + edit.oldString.length);
        }
      }

      const tmpPath = `${resolved}.helm-tmp.${process.pid}.${Date.now()}`;
      try {
        const mode = fs.statSync(resolved).mode;
        fs.writeFileSync(tmpPath, next, { encoding: "utf-8", mode });
        fs.renameSync(tmpPath, resolved);
      } catch (err) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
        return `Error: failed to write "${rawPath}": ${err instanceof Error ? err.message : String(err)}`;
      }

      return JSON.stringify({
        path: rawPath,
        editsApplied: args.edits.length,
        totalReplacements,
      });
    },
  };
}

// ── Delete file / directory ───────────────────────────────────────────────

export function createDeleteFileTool(opts: FileToolOptions): Tool {
  return {
    name: "delete_file",
    description:
      "Delete a file, symlink, or directory within the workspace. Refuses to delete workspace root or non-empty directories unless recursive is true.",
    riskLevel: RiskLevel.HIGH,
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Path to delete" },
        recursive: {
          type: "boolean",
          description: "Allow deleting non-empty directories (default: false)",
        },
      },
      required: ["filePath"],
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      throwIfAborted(signal);
      const rawPath = String(args.filePath ?? "");
      if (!rawPath) return "Error: filePath is required";
      const recursive = args.recursive === true;

      let resolved: string;
      try {
        resolved = opts.guard.validate(rawPath);
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      if (path.resolve(resolved) === opts.guard.root) {
        return "Error: refusing to delete workspace root";
      }

      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(resolved);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
          return `Error: file not found: "${rawPath}"`;
        }
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      try {
        if (lstat.isSymbolicLink()) {
          fs.unlinkSync(resolved);
          return JSON.stringify({ path: rawPath, deleted: true, type: "symlink" });
        }
        if (lstat.isDirectory()) {
          const entries = fs.readdirSync(resolved);
          if (entries.length > 0 && !recursive) {
            return `Error: directory "${rawPath}" is not empty; pass recursive: true to delete it`;
          }
          fs.rmSync(resolved, { recursive, force: false });
          return JSON.stringify({ path: rawPath, deleted: true, type: "directory" });
        }
        fs.unlinkSync(resolved);
        return JSON.stringify({ path: rawPath, deleted: true, type: "file" });
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}

// ── Registration helper ───────────────────────────────────────────────────

export function registerFileTools(
  toolRuntime: { register(tool: Tool): void },
  workspaceRoot: string,
): WorkspaceGuard {
  const guard = new WorkspaceGuard(workspaceRoot);
  const opts: FileToolOptions = { guard };

  toolRuntime.register(createReadTool(opts));
  toolRuntime.register(createWriteTool(opts));
  toolRuntime.register(createEditTool(opts));
  toolRuntime.register(createMultiEditTool(opts));
  toolRuntime.register(createDeleteFileTool(opts));
  toolRuntime.register(createLsTool(opts));
  toolRuntime.register(createGlobTool(opts));
  toolRuntime.register(createGrepTool(opts));

  return guard;
}

// ── Risk level metadata ───────────────────────────────────────────────────

export const FILE_TOOL_RISK_LEVELS: Record<string, RiskLevel> = {
  read: RiskLevel.LOW,
  ls: RiskLevel.LOW,
  glob: RiskLevel.LOW,
  grep: RiskLevel.LOW,
  write: RiskLevel.HIGH,
  edit: RiskLevel.HIGH,
  multi_edit: RiskLevel.HIGH,
  delete_file: RiskLevel.HIGH,
};
