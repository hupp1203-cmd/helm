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

// ── Glob (ReDoS-proof O(N*M) DP matcher + brace expansion) ───────────────

const MAX_BRACE_EXPANSIONS = 64;

/**
 * Expand `{a,b}` brace groups in a glob pattern, supporting nesting and
 * capping total expansions to prevent exponential blowup.
 */
export function expandBraces(
  pattern: string,
  maxExpansions: number = MAX_BRACE_EXPANSIONS,
): string[] {
  const queue: string[] = [pattern];
  const out: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const group = findFirstBraceGroup(current);
    if (!group) {
      out.push(current);
      continue;
    }

    const prefix = current.slice(0, group.open);
    const suffix = current.slice(group.close + 1);

    // If expanding this group would exceed the cap, keep the pattern literal
    if (out.length + queue.length + group.alternatives.length > maxExpansions) {
      out.push(current);
      continue;
    }

    for (const alt of group.alternatives) {
      queue.push(prefix + alt + suffix);
    }
  }

  return out;
}

function findFirstBraceGroup(
  pattern: string,
): { open: number; close: number; alternatives: string[] } | null {
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "{") {
      let depth = 1;
      let j = i + 1;
      const alternatives: string[] = [];
      let segStart = j;

      while (j < pattern.length && depth > 0) {
        const c = pattern[j]!;
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === "{") {
          depth++;
        } else if (c === "}") {
          depth--;
          if (depth === 0) {
            alternatives.push(pattern.slice(segStart, j));
            break;
          }
        } else if (c === "," && depth === 1) {
          alternatives.push(pattern.slice(segStart, j));
          segStart = j + 1;
        }
        j++;
      }

      if (depth === 0 && alternatives.length > 1) {
        return { open: i, close: j, alternatives };
      }
      // Unclosed brace or brace without comma (e.g. `{foo}`) — leave literal and continue searching
      if (depth === 0) {
        i = j + 1;
        continue;
      }
      return null;
    }
    i++;
  }
  return null;
}

type GlobToken =
  | { kind: "literal"; ch: string }
  | { kind: "qmark" }
  | { kind: "star" }
  | { kind: "globstar" }
  | { kind: "globstar_slash" }
  | { kind: "charclass"; test: (ch: string) => boolean };

function compileCharClass(spec: string): (ch: string) => boolean {
  let negated = false;
  let idx = 0;
  if (spec.startsWith("!") || spec.startsWith("^")) {
    negated = true;
    idx = 1;
  }

  const singles = new Set<string>();
  const ranges: Array<[number, number]> = [];

  while (idx < spec.length) {
    const startCh = spec[idx]!;
    if (idx + 2 < spec.length && spec[idx + 1] === "-") {
      const endCh = spec[idx + 2]!;
      const lo = startCh.charCodeAt(0);
      const hi = endCh.charCodeAt(0);
      if (lo <= hi) {
        ranges.push([lo, hi]);
      } else {
        singles.add(startCh);
        singles.add("-");
        singles.add(endCh);
      }
      idx += 3;
    } else {
      singles.add(startCh);
      idx += 1;
    }
  }

  return (ch: string): boolean => {
    if (ch === "/") return false;
    let matched = singles.has(ch);
    if (!matched && ranges.length > 0) {
      const code = ch.charCodeAt(0);
      for (const [lo, hi] of ranges) {
        if (code >= lo && code <= hi) {
          matched = true;
          break;
        }
      }
    }
    return negated ? !matched : matched;
  };
}

function tokenizeGlob(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      if (i + 1 < pattern.length) {
        tokens.push({ kind: "literal", ch: pattern[i + 1]! });
        i += 2;
      } else {
        tokens.push({ kind: "literal", ch: "\\" });
        i += 1;
      }
    } else if (ch === "*") {
      // Collapse consecutive stars: single '*' vs '**' (globstar)
      let starCount = 1;
      while (i + starCount < pattern.length && pattern[i + starCount] === "*") {
        starCount++;
      }
      i += starCount;
      if (starCount >= 2) {
        if (pattern[i] === "/") {
          tokens.push({ kind: "globstar_slash" });
          i++;
        } else {
          tokens.push({ kind: "globstar" });
        }
      } else {
        tokens.push({ kind: "star" });
      }
    } else if (ch === "?") {
      tokens.push({ kind: "qmark" });
      i++;
    } else if (ch === "[") {
      // Find closing ']' (allowing leading ']' immediately after '[' or '[!' / '[^')
      let searchFrom = i + 1;
      if (searchFrom < pattern.length && (pattern[searchFrom] === "!" || pattern[searchFrom] === "^")) {
        searchFrom++;
      }
      if (searchFrom < pattern.length && pattern[searchFrom] === "]") {
        searchFrom++;
      }
      const end = pattern.indexOf("]", searchFrom);
      if (end === -1) {
        tokens.push({ kind: "literal", ch: "[" });
        i++;
      } else {
        const spec = pattern.slice(i + 1, end);
        tokens.push({ kind: "charclass", test: compileCharClass(spec) });
        i = end + 1;
      }
    } else {
      tokens.push({ kind: "literal", ch });
      i++;
    }
  }
  return tokens;
}

/**
 * ReDoS-proof O(N * M) dynamic programming glob matcher for a single (brace-expanded) pattern.
 * Supports `*`, `**`, `**\/`, `?`, `[abc]`/`[a-z]`/`[!0-9]`, and `\` escapes.
 */
function matchSingleGlob(target: string, pattern: string): boolean {
  const tokens = tokenizeGlob(pattern);
  const n = target.length;
  let prev = new Uint8Array(n + 1);
  let curr = new Uint8Array(n + 1);
  prev[0] = 1;

  for (const tok of tokens) {
    curr.fill(0);
    let anyActive = false;

    switch (tok.kind) {
      case "literal":
        for (let i = 0; i < n; i++) {
          if (prev[i] && target[i] === tok.ch) {
            curr[i + 1] = 1;
            anyActive = true;
          }
        }
        break;
      case "qmark":
        for (let i = 0; i < n; i++) {
          if (prev[i] && target[i] !== "/") {
            curr[i + 1] = 1;
            anyActive = true;
          }
        }
        break;
      case "charclass":
        for (let i = 0; i < n; i++) {
          if (prev[i] && tok.test(target[i]!)) {
            curr[i + 1] = 1;
            anyActive = true;
          }
        }
        break;
      case "star": {
        let active = false;
        for (let i = 0; i <= n; i++) {
          if (prev[i]) active = true;
          if (active) {
            curr[i] = 1;
            anyActive = true;
          }
          if (i < n && target[i] === "/") active = false;
        }
        break;
      }
      case "globstar": {
        let active = false;
        for (let i = 0; i <= n; i++) {
          if (prev[i]) active = true;
          if (active) {
            curr[i] = 1;
            anyActive = true;
          }
        }
        break;
      }
      case "globstar_slash": {
        let entered = false;
        for (let i = 0; i <= n; i++) {
          if (prev[i]) {
            entered = true;
            curr[i] = 1;
            anyActive = true;
          }
          if (entered && i < n && target[i] === "/") {
            curr[i + 1] = 1;
            anyActive = true;
          }
        }
        break;
      }
    }

    if (!anyActive) return false;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n] === 1;
}

/**
 * ReDoS-proof glob matcher supporting `{a,b}` brace expansion, `*`, `**`, `?`, and `[...]` classes.
 */
export function matchGlob(pattern: string, target: string): boolean {
  const expanded = expandBraces(pattern);
  for (const p of expanded) {
    if (matchSingleGlob(target, p)) return true;
  }
  return false;
}

// ── .gitignore matcher ───────────────────────────────────────────────────

interface GitignoreRule {
  pattern: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
}

function parseGitignoreLine(rawLine: string): GitignoreRule | null {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

  // Strip unescaped trailing spaces
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") {
    // Count preceding backslashes
    let bs = 0;
    let k = end - 2;
    while (k >= 0 && line[k] === "\\") {
      bs++;
      k--;
    }
    if (bs % 2 === 1) break;
    end--;
  }
  let pat = line.slice(0, end);
  if (pat.length === 0) return null;

  // Comments
  if (pat.startsWith("#")) return null;

  // Negation
  let negated = false;
  if (pat.startsWith("!")) {
    negated = true;
    pat = pat.slice(1);
    if (pat.length === 0) return null;
  }

  // Handle escaped leading '#' or '!'
  if (pat.startsWith("\\#") || pat.startsWith("\\!")) {
    pat = pat.slice(1);
  }

  // Directory-only patterns ending with '/'
  let dirOnly = false;
  if (pat.endsWith("/")) {
    dirOnly = true;
    while (pat.endsWith("/")) {
      pat = pat.slice(0, -1);
    }
    if (pat.length === 0) return null;
  }

  // Leading '/' or internal '/' anchors the rule to the workspace root
  let anchored = false;
  if (pat.startsWith("/")) {
    anchored = true;
    pat = pat.slice(1);
    if (pat.length === 0) return null;
  } else if (pat.includes("/")) {
    anchored = true;
  }

  return { pattern: pat, negated, dirOnly, anchored };
}

export class GitignoreMatcher {
  constructor(private readonly rules: GitignoreRule[]) {}

  static fromContent(content: string): GitignoreMatcher {
    const rules: GitignoreRule[] = [];
    for (const line of content.split("\n")) {
      const parsed = parseGitignoreLine(line);
      if (parsed) rules.push(parsed);
    }
    return new GitignoreMatcher(rules);
  }

  get ruleCount(): number {
    return this.rules.length;
  }

  private matchesDirect(relPath: string, isDir: boolean): boolean {
    let ignored = false;
    const baseName = path.posix.basename(relPath);
    for (const rule of this.rules) {
      if (rule.dirOnly && !isDir) continue;
      const target = rule.anchored ? relPath : baseName;
      if (matchGlob(rule.pattern, target)) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  }

  isIgnored(relPath: string, isDir: boolean): boolean {
    if (this.rules.length === 0) return false;
    let norm = relPath.split(path.sep).join("/");
    while (norm.startsWith("./")) norm = norm.slice(2);
    while (norm.startsWith("/")) norm = norm.slice(1);
    while (norm.endsWith("/")) norm = norm.slice(0, -1);
    if (norm.length === 0 || norm === ".") return false;

    // If any ancestor directory is ignored, everything beneath it is ignored (per git semantics)
    const parts = norm.split("/");
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join("/");
      if (this.matchesDirect(ancestor, true)) {
        return true;
      }
    }

    return this.matchesDirect(norm, isDir);
  }
}

export function loadRootGitignore(workspaceRoot: string): GitignoreMatcher | null {
  try {
    const giPath = path.join(workspaceRoot, ".gitignore");
    const stat = fs.statSync(giPath);
    if (!stat.isFile() || stat.size > MAX_READ_BYTES) return null;
    const content = fs.readFileSync(giPath, "utf-8");
    const matcher = GitignoreMatcher.fromContent(content);
    return matcher.ruleCount > 0 ? matcher : null;
  } catch {
    return null;
  }
}

interface GlobContext {
  guard: WorkspaceGuard;
  visitedDirs: Set<string>;
  results: Set<string>;
  ignoredDirs: Set<string>;
  gitignore: GitignoreMatcher | null;
  signal?: AbortSignal;
}

function isGitignoredEntry(
  ctx: GlobContext,
  fullPath: string,
  isDir: boolean,
): boolean {
  if (!ctx.gitignore) return false;
  const rel = path.relative(ctx.guard.root, fullPath);
  return ctx.gitignore.isIgnored(rel, isDir);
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
        let isDir = entry.isDirectory();
        if (!isDir && entry.isSymbolicLink()) {
          try {
            isDir = fs.statSync(fullPath).isDirectory();
          } catch {
            // broken symlink
          }
        }
        if (isGitignoredEntry(ctx, fullPath, isDir)) continue;
        ctx.results.add(fullPath);
        if (isDir) {
          globWalk(fullPath, segments, depth + 1, ctx);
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
            if (isGitignoredEntry(ctx, subPath, true)) continue;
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
        let isDir = entry.isDirectory();
        if (!isDir && entry.isSymbolicLink()) {
          try {
            isDir = fs.statSync(fullPath).isDirectory();
          } catch {
            // broken symlink
          }
        }
        if (isGitignoredEntry(ctx, fullPath, isDir)) continue;
        ctx.results.add(fullPath);
      } else if (entry.isDirectory() || entry.isSymbolicLink()) {
        if (ctx.ignoredDirs.has(entry.name)) continue;
        try {
          const stat = fs.statSync(fullPath);
          if (stat.isDirectory()) {
            if (isGitignoredEntry(ctx, fullPath, true)) continue;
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
  respectGitignore: boolean,
  signal?: AbortSignal,
): string[] {
  const expandedPatterns = expandBraces(pattern);
  const gitignore =
    !includeIgnored && respectGitignore
      ? loadRootGitignore(guard.root)
      : null;

  const results = new Set<string>();

  for (const expanded of expandedPatterns) {
    const segments = expanded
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
      results,
      ignoredDirs,
      gitignore,
      signal,
    };
    globWalk(baseDir, segments.length > 0 ? segments : [], 0, ctx);
  }

  return [...results].sort();
}

// ── Tool factories ────────────────────────────────────────────────────────

export interface FileToolOptions {
  guard: WorkspaceGuard;
  /** Whether glob/grep should respect root .gitignore by default (default true). */
  respectGitignore?: boolean;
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
        withLineNumbers: {
          type: "boolean",
          description: "Prefix each returned line with its 1-indexed line number ('1: ...'). Default: false.",
        },
      },
      required: ["filePath"],
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      throwIfAborted(signal);
      const rawPath = String(args.filePath ?? "");
      if (!rawPath) return "Error: filePath is required";

      const withLineNumbers = args.withLineNumbers === true;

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
        const slicedLines = lines.slice(offset, offset + effectiveLimit);
        const sliced = withLineNumbers
          ? slicedLines.map((line, i) => `${offset + i + 1}: ${line}`).join("\n")
          : slicedLines.join("\n");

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

// ── Fuzzy / whitespace-normalized closest-match diagnostic for edit ──────

function normalizeWhitespace(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

function bigramDiceSimilarity(a: string, b: string): number {
  if (a === b) return a.length > 0 ? 1 : 0.5;
  if (a.length === 0 || b.length === 0) return 0;

  if (a.length === 1 || b.length === 1) {
    return a.includes(b) || b.includes(a) ? 0.6 : 0;
  }

  const bigramsA = new Map<string, number>();
  const totalA = a.length - 1;
  for (let i = 0; i < totalA; i++) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) ?? 0) + 1);
  }

  let intersection = 0;
  const totalB = b.length - 1;
  for (let i = 0; i < totalB; i++) {
    const bg = b.slice(i, i + 2);
    const count = bigramsA.get(bg);
    if (count && count > 0) {
      intersection++;
      bigramsA.set(bg, count - 1);
    }
  }

  const dice = (2 * intersection) / (totalA + totalB);
  // Boost when the shorter normalized line is an exact substring of the longer line
  if (a.includes(b) || b.includes(a)) {
    const containment = Math.min(a.length, b.length) / Math.max(a.length, b.length);
    return Math.max(dice, 0.5 + 0.45 * containment);
  }
  return dice;
}

const MAX_FUZZY_SCAN_LINES = 5000;
const MIN_FUZZY_MATCH_SCORE = 0.4;
const MAX_HINT_LINES = 8;
const MAX_HINT_CHARS = 600;

function findClosestMatchHint(content: string, oldString: string): string | null {
  if (content.length === 0 || oldString.length === 0) return null;

  const fileLines = content.split("\n");
  const needleLines = oldString.split("\n");
  const windowLen = Math.min(needleLines.length, fileLines.length);
  if (windowLen === 0) return null;

  const scanCount = Math.min(fileLines.length, MAX_FUZZY_SCAN_LINES);
  const normFile: string[] = new Array(scanCount);
  for (let i = 0; i < scanCount; i++) {
    normFile[i] = normalizeWhitespace(fileLines[i]!);
  }
  const normNeedle = needleLines.slice(0, windowLen).map(normalizeWhitespace);

  // Pass 1: exact whitespace-normalized block match
  const maxStart = scanCount - windowLen;
  for (let start = 0; start <= maxStart; start++) {
    let allExact = true;
    for (let k = 0; k < windowLen; k++) {
      if (normFile[start + k] !== normNeedle[k]) {
        allExact = false;
        break;
      }
    }
    if (allExact) {
      return formatClosestMatchHint(fileLines, start, windowLen);
    }
  }

  // Pass 2: fuzzy line-window scoring (bigram Dice + substring containment)
  let bestStart = -1;
  let bestScore = 0;

  for (let start = 0; start <= maxStart; start++) {
    let sum = 0;
    let nonEmptyWeight = 0;
    for (let k = 0; k < windowLen; k++) {
      const nl = normNeedle[k]!;
      const fl = normFile[start + k]!;
      const weight = nl.length > 0 ? 1 : 0.25;
      sum += bigramDiceSimilarity(nl, fl) * weight;
      nonEmptyWeight += weight;
    }
    const score = nonEmptyWeight > 0 ? sum / nonEmptyWeight : 0;
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }

  if (bestStart === -1 || bestScore < MIN_FUZZY_MATCH_SCORE) {
    return null;
  }

  return formatClosestMatchHint(fileLines, bestStart, windowLen);
}

function formatClosestMatchHint(
  fileLines: string[],
  startIdx: number,
  windowLen: number,
): string {
  const startLine = startIdx + 1;
  const endLine = startIdx + windowLen;
  const shown = Math.min(windowLen, MAX_HINT_LINES);
  const linesOut: string[] = [];
  for (let i = 0; i < shown; i++) {
    linesOut.push(`${startLine + i}: ${fileLines[startIdx + i]}`);
  }
  let snippet = linesOut.join("\n");
  if (windowLen > shown) {
    snippet += "\n...";
  }
  if (snippet.length > MAX_HINT_CHARS) {
    snippet = snippet.slice(0, MAX_HINT_CHARS) + "...";
  }
  return `Closest match near lines ${startLine}-${endLine}:\n${snippet}`;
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
        const hint = findClosestMatchHint(content, oldString);
        return hint
          ? `Error: string not found in "${rawPath}". ${hint}`
          : `Error: string not found in "${rawPath}"`;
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
        pattern: { type: "string", description: "Glob pattern (e.g., **/*.ts or **/*.{ts,tsx})" },
        dirPath: {
          type: "string",
          description: "Directory to search from (defaults to workspace root)",
        },
        includeIgnored: {
          type: "boolean",
          description: "Include .git, node_modules, and .gitignore-excluded paths (default false)",
        },
        respectGitignore: {
          type: "boolean",
          description: "Respect root .gitignore rules (default true; bypassed if includeIgnored is true)",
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
      const respectGitignore =
        args.respectGitignore !== undefined
          ? args.respectGitignore === true
          : (opts.respectGitignore ?? true);

      if (!pattern) return "Error: pattern is required";

      let resolvedDir: string;
      try {
        resolvedDir = opts.guard.validate(rawDir);
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      try {
        const matches = runGlob(
          pattern,
          resolvedDir,
          opts.guard,
          includeIgnored,
          respectGitignore,
          signal,
        );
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

export interface GrepFileMatch {
  file: string;
  matchCount: number;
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
          description: "Optional filename glob filter (e.g., *.ts or *.{ts,tsx})",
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
          description: "Maximum number of matches (or files when filesOnly is true) to return (default 100, max 500)",
        },
        contextLines: {
          type: "number",
          description: "Number of context lines before and after each match (default 0, max 5)",
        },
        filesOnly: {
          type: "boolean",
          description: "Return deduplicated matching file paths and match counts instead of line matches (default false)",
        },
        includeIgnored: {
          type: "boolean",
          description: "Include .git, node_modules, dist, and .gitignore-excluded paths (default false)",
        },
        respectGitignore: {
          type: "boolean",
          description: "Respect root .gitignore rules (default true; bypassed if includeIgnored is true)",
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
      const filesOnly = args.filesOnly === true;
      const includeIgnored = args.includeIgnored === true;
      const respectGitignore =
        args.respectGitignore !== undefined
          ? args.respectGitignore === true
          : (opts.respectGitignore ?? true);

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

      const gitignore =
        !includeIgnored && respectGitignore
          ? loadRootGitignore(opts.guard.root)
          : null;

      const matches: GrepMatch[] = [];
      const fileMatches: GrepFileMatch[] = [];
      const seenFiles = new Set<string>();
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
          const relPath = path.relative(opts.guard.root, filePath);
          if (seenFiles.has(relPath)) return;
          seenFiles.add(relPath);

          const content = fs.readFileSync(filePath, "utf-8");
          const lines = content.split("\n");

          if (filesOnly) {
            let matchCount = 0;
            for (let i = 0; i < lines.length; i++) {
              if (matcher.test(lines[i]!)) {
                matchCount++;
              }
            }
            if (matchCount > 0) {
              if (fileMatches.length >= maxResults) {
                truncated = true;
                return;
              }
              fileMatches.push({ file: relPath, matchCount });
            }
            return;
          }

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
          if (!includeIgnored && GREP_IGNORED_DIRS.has(entry.name)) continue;

          const fullPath = path.join(dir, entry.name);
          try {
            opts.guard.validate(fullPath);
            const stat = fs.statSync(fullPath);
            const relPath = path.relative(opts.guard.root, fullPath);
            if (stat.isDirectory()) {
              if (gitignore && gitignore.isIgnored(relPath, true)) continue;
              walk(fullPath, depth + 1);
            } else if (stat.isFile()) {
              if (gitignore && gitignore.isIgnored(relPath, false)) continue;
              if (fileGlob) {
                const target = fileGlob.includes("/")
                  ? relPath.split(path.sep).join("/")
                  : entry.name;
                if (!matchGlob(fileGlob, target)) continue;
              }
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

      if (filesOnly) {
        const totalMatches = fileMatches.reduce((sum, f) => sum + f.matchCount, 0);
        return JSON.stringify({
          pattern,
          filesOnly: true,
          files: fileMatches,
          count: fileMatches.length,
          totalMatches,
          truncated,
        });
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

// ── Apply unified diff patch (atomic across files) ────────────────────────

export interface ParsedHunkLine {
  type: "context" | "add" | "remove";
  text: string;
}

export interface ParsedHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: ParsedHunkLine[];
  oldNoNewline: boolean;
  newNoNewline: boolean;
}

export interface ParsedFilePatch {
  oldPath: string | null;
  newPath: string | null;
  hunks: ParsedHunk[];
}

export interface ApplyPatchFileResult {
  path: string;
  action: "modified" | "created" | "deleted";
  hunksApplied: number;
  linesAdded: number;
  linesRemoved: number;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function stripDiffHeaderPath(rawSpec: string): string | null {
  // Strip optional tab + timestamp suffix produced by `diff -u`
  const tabIdx = rawSpec.indexOf("\t");
  let spec = (tabIdx === -1 ? rawSpec : rawSpec.slice(0, tabIdx)).trim();
  if (spec.endsWith("\r")) spec = spec.slice(0, -1).trim();

  // Handle C-style quoted paths from git diff
  if (spec.length >= 2 && spec.startsWith('"') && spec.endsWith('"')) {
    spec = spec
      .slice(1, -1)
      .replace(/\\(["\\tn])/g, (_, c: string) =>
        c === "t" ? "\t" : c === "n" ? "\n" : c,
      );
  }

  if (spec === "/dev/null" || spec === "a/dev/null" || spec === "b/dev/null") {
    return null;
  }
  return spec.length > 0 ? spec : null;
}

function normalizeDiffPathPair(
  rawOld: string | null,
  rawNew: string | null,
): { oldPath: string | null; newPath: string | null } {
  if (rawOld === null && rawNew !== null) {
    return {
      oldPath: null,
      newPath: rawNew.startsWith("b/") ? rawNew.slice(2) : rawNew,
    };
  }
  if (rawOld !== null && rawNew === null) {
    return {
      oldPath: rawOld.startsWith("a/") ? rawOld.slice(2) : rawOld,
      newPath: null,
    };
  }
  if (rawOld !== null && rawNew !== null) {
    if (rawOld.startsWith("a/") && rawNew.startsWith("b/")) {
      return { oldPath: rawOld.slice(2), newPath: rawNew.slice(2) };
    }
    return { oldPath: rawOld, newPath: rawNew };
  }
  return { oldPath: null, newPath: null };
}

export function parseUnifiedDiff(patchText: string): ParsedFilePatch[] {
  if (!patchText || patchText.trim().length === 0) {
    throw new Error("patch is empty");
  }

  const rawLines = patchText.split("\n");
  // Drop a single trailing empty element caused by a trailing newline
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const stripCr = (s: string) => (s.endsWith("\r") ? s.slice(0, -1) : s);

  const filePatches: ParsedFilePatch[] = [];
  let i = 0;

  while (i < rawLines.length) {
    const headerLine = stripCr(rawLines[i]!);

    // Skip blank lines or git metadata headers preceding `--- `
    if (
      headerLine === "" ||
      headerLine.startsWith("diff --git ") ||
      headerLine.startsWith("index ") ||
      headerLine.startsWith("old mode ") ||
      headerLine.startsWith("new mode ") ||
      headerLine.startsWith("new file mode ") ||
      headerLine.startsWith("deleted file mode ") ||
      headerLine.startsWith("similarity index ") ||
      headerLine.startsWith("dissimilarity index ") ||
      headerLine.startsWith("rename from ") ||
      headerLine.startsWith("rename to ")
    ) {
      i++;
      continue;
    }

    if (!headerLine.startsWith("--- ")) {
      throw new Error(`unexpected line ${i + 1} outside file header: "${headerLine}"`);
    }

    const rawOld = stripDiffHeaderPath(headerLine.slice(4));
    i++;
    if (i >= rawLines.length) {
      throw new Error(`missing "+++ " header after "${headerLine}"`);
    }
    const plusLine = stripCr(rawLines[i]!);
    if (!plusLine.startsWith("+++ ")) {
      throw new Error(`expected "+++ " header at line ${i + 1}, got: "${plusLine}"`);
    }
    const rawNew = stripDiffHeaderPath(plusLine.slice(4));
    i++;

    const { oldPath, newPath } = normalizeDiffPathPair(rawOld, rawNew);
    if (oldPath === null && newPath === null) {
      throw new Error(`both old and new paths are /dev/null near line ${i}`);
    }

    const hunks: ParsedHunk[] = [];

    while (i < rawLines.length) {
      const peek = stripCr(rawLines[i]!);
      if (peek.startsWith("diff --git ") || peek.startsWith("--- ")) {
        break;
      }
      if (peek === "") {
        i++;
        continue;
      }
      const match = HUNK_HEADER_RE.exec(peek);
      if (!match) {
        throw new Error(`expected hunk header "@@ ... @@" at line ${i + 1}, got: "${peek}"`);
      }

      const oldStart = Number(match[1]);
      const oldCount = match[2] !== undefined ? Number(match[2]) : 1;
      const newStart = Number(match[3]);
      const newCount = match[4] !== undefined ? Number(match[4]) : 1;
      i++;

      const lines: ParsedHunkLine[] = [];
      let seenOld = 0;
      let seenNew = 0;
      let oldNoNewline = false;
      let newNoNewline = false;
      let lastType: "context" | "add" | "remove" | null = null;

      while (i < rawLines.length) {
        const rawLine = rawLines[i]!;
        const cleanLine = stripCr(rawLine);

        if (cleanLine === "\\ No newline at end of file") {
          if (lastType === "remove" || lastType === "context") {
            oldNoNewline = true;
          }
          if (lastType === "add" || lastType === "context") {
            newNoNewline = true;
          }
          i++;
          continue;
        }

        if (seenOld >= oldCount && seenNew >= newCount) {
          break;
        }

        if (cleanLine.startsWith(" ")) {
          lines.push({ type: "context", text: cleanLine.slice(1) });
          seenOld++;
          seenNew++;
          lastType = "context";
          i++;
        } else if (cleanLine.startsWith("-")) {
          lines.push({ type: "remove", text: cleanLine.slice(1) });
          seenOld++;
          lastType = "remove";
          i++;
        } else if (cleanLine.startsWith("+")) {
          lines.push({ type: "add", text: cleanLine.slice(1) });
          seenNew++;
          lastType = "add";
          i++;
        } else if (cleanLine === "") {
          // Many diff producers strip trailing whitespace on empty context lines
          lines.push({ type: "context", text: "" });
          seenOld++;
          seenNew++;
          lastType = "context";
          i++;
        } else {
          throw new Error(`invalid hunk line at line ${i + 1}: "${cleanLine}"`);
        }
      }

      if (seenOld !== oldCount || seenNew !== newCount) {
        throw new Error(
          `hunk line count mismatch for "${newPath ?? oldPath}" at @@ -${oldStart},${oldCount} +${newStart},${newCount} @@ (expected -${oldCount} +${newCount}, got -${seenOld} +${seenNew})`,
        );
      }

      hunks.push({
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines,
        oldNoNewline,
        newNoNewline,
      });
    }

    filePatches.push({ oldPath, newPath, hunks });
  }

  if (filePatches.length === 0) {
    throw new Error("no file patches found in input");
  }

  return filePatches;
}

const MAX_HUNK_FUZZ_OFFSET = 50;

function applyHunksInMemory(
  displayPath: string,
  initialContent: string,
  hunks: ParsedHunk[],
): {
  content: string;
  linesRemaining: number;
  linesAdded: number;
  linesRemoved: number;
} {
  const eol = initialContent.includes("\r\n") ? "\r\n" : "\n";
  let hasTrailingNewline = initialContent.endsWith("\n");
  const withoutTrailingEol = hasTrailingNewline
    ? initialContent.endsWith("\r\n")
      ? initialContent.slice(0, -2)
      : initialContent.slice(0, -1)
    : initialContent;
  const lines =
    initialContent.length === 0
      ? []
      : withoutTrailingEol.split(/\r?\n/);

  let lineOffset = 0;
  let minNextIdx = 0;
  let linesAdded = 0;
  let linesRemoved = 0;

  for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
    const hunk = hunks[hIdx]!;
    const expectedOld: string[] = [];
    const replacement: string[] = [];

    for (const hl of hunk.lines) {
      if (hl.type === "context") {
        expectedOld.push(hl.text);
        replacement.push(hl.text);
      } else if (hl.type === "remove") {
        expectedOld.push(hl.text);
        linesRemoved++;
      } else {
        replacement.push(hl.text);
        linesAdded++;
      }
    }

    const expectedIdx =
      (hunk.oldStart === 0 ? 0 : hunk.oldStart - 1) + lineOffset;

    const matchesAt = (idx: number): boolean => {
      if (idx < minNextIdx || idx + expectedOld.length > lines.length) {
        return false;
      }
      for (let k = 0; k < expectedOld.length; k++) {
        if (lines[idx + k] !== expectedOld[k]) return false;
      }
      return true;
    };

    let matchIdx = -1;
    if (expectedOld.length === 0) {
      if (expectedIdx >= minNextIdx && expectedIdx <= lines.length) {
        matchIdx = expectedIdx;
      }
    } else if (matchesAt(expectedIdx)) {
      matchIdx = expectedIdx;
    } else {
      // Allow unique line-number offset match within a bounded window while
      // strictly requiring every context/removed line to match identically.
      const candidates: number[] = [];
      const low = Math.max(minNextIdx, expectedIdx - MAX_HUNK_FUZZ_OFFSET);
      const high = Math.min(
        lines.length - expectedOld.length,
        expectedIdx + MAX_HUNK_FUZZ_OFFSET,
      );
      for (let idx = low; idx <= high; idx++) {
        if (matchesAt(idx)) {
          candidates.push(idx);
        }
      }
      if (candidates.length === 1) {
        matchIdx = candidates[0]!;
      }
    }

    if (matchIdx === -1) {
      throw new Error(
        `hunk #${hIdx + 1} failed to apply to "${displayPath}" at line ${hunk.oldStart}`,
      );
    }

    const touchesEnd = matchIdx + expectedOld.length === lines.length;
    const wasEmpty = lines.length === 0;
    lines.splice(matchIdx, expectedOld.length, ...replacement);

    if (touchesEnd) {
      if (hunk.newNoNewline) {
        hasTrailingNewline = false;
      } else if (hunk.oldNoNewline || (wasEmpty && replacement.length > 0)) {
        hasTrailingNewline = true;
      }
    }

    lineOffset += replacement.length - expectedOld.length;
    minNextIdx = matchIdx + replacement.length;
  }

  const content =
    lines.length === 0
      ? ""
      : lines.join(eol) + (hasTrailingNewline ? eol : "");

  return { content, linesRemaining: lines.length, linesAdded, linesRemoved };
}

interface StagedPatchOp {
  displayPath: string;
  resolved: string;
  action: "modified" | "created" | "deleted";
  newContent?: string;
  mode?: number;
  hunksApplied: number;
  linesAdded: number;
  linesRemoved: number;
}

export function createApplyPatchTool(opts: FileToolOptions): Tool {
  return {
    name: "apply_patch",
    description:
      "Apply a unified diff patch (--- a/... +++ b/... @@ -l,s +l,s @@) atomically across one or more workspace files. Supports modifying, creating (/dev/null -> file), and deleting (file -> /dev/null) files. Validates all paths and hunks before writing anything to disk.",
    riskLevel: RiskLevel.HIGH,
    parameters: {
      type: "object",
      properties: {
        patch: {
          type: "string",
          description: "Unified diff patch text to apply atomically",
        },
      },
      required: ["patch"],
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      throwIfAborted(signal);
      const patchText = String(args.patch ?? "");
      if (!patchText.trim()) {
        return "Error: patch is required";
      }

      // Phase 1: Parse unified diff
      let parsedFiles: ParsedFilePatch[];
      try {
        parsedFiles = parseUnifiedDiff(patchText);
      } catch (err) {
        return `Error: invalid patch — ${err instanceof Error ? err.message : String(err)}`;
      }

      // Phase 2: Validate ALL workspace paths and apply ALL hunks in memory
      const stagedOps: StagedPatchOp[] = [];
      const seenResolvedPaths = new Set<string>();

      for (const fp of parsedFiles) {
        throwIfAborted(signal);

        const isCreate = fp.oldPath === null && fp.newPath !== null;
        const isDelete = fp.oldPath !== null && fp.newPath === null;

        if (!isCreate && !isDelete && fp.oldPath !== fp.newPath) {
          return `Error: renaming "${fp.oldPath}" to "${fp.newPath}" is not supported in apply_patch; use separate delete/create hunks (no files modified)`;
        }

        const displayPath = (isCreate ? fp.newPath : fp.oldPath)!;
        let resolved: string;
        try {
          resolved = opts.guard.validate(displayPath);
        } catch (err) {
          return `Error: ${err instanceof Error ? err.message : String(err)} (no files modified)`;
        }

        if (seenResolvedPaths.has(resolved)) {
          return `Error: duplicate patch entry for "${displayPath}" (no files modified)`;
        }
        seenResolvedPaths.add(resolved);

        if (isCreate) {
          // Reject creating over an existing file or directory
          if (fs.existsSync(resolved)) {
            return `Error: cannot create "${displayPath}" — path already exists (no files modified)`;
          }
          for (const h of fp.hunks) {
            if (h.oldCount !== 0) {
              return `Error: invalid create hunk for "${displayPath}" — expected 0 old lines (no files modified)`;
            }
          }
          try {
            const applied = applyHunksInMemory(displayPath, "", fp.hunks);
            stagedOps.push({
              displayPath,
              resolved,
              action: "created",
              newContent: applied.content,
              hunksApplied: fp.hunks.length,
              linesAdded: applied.linesAdded,
              linesRemoved: 0,
            });
          } catch (err) {
            return `Error: ${err instanceof Error ? err.message : String(err)} (no files modified)`;
          }
        } else if (isDelete) {
          if (path.resolve(resolved) === opts.guard.root) {
            return "Error: refusing to delete workspace root (no files modified)";
          }
          let existingContent: string;
          try {
            const stat = fs.statSync(resolved);
            if (!stat.isFile()) {
              return `Error: "${displayPath}" is not a file (no files modified)`;
            }
            if (stat.size > MAX_READ_BYTES) {
              return `Error: "${displayPath}" is too large (${stat.size} bytes, max ${MAX_READ_BYTES} bytes) (no files modified)`;
            }
            if (isBinary(resolved)) {
              return `Error: "${displayPath}" appears to be a binary file and cannot be patched (no files modified)`;
            }
            existingContent = fs.readFileSync(resolved, "utf-8");
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === "ENOENT") {
              return `Error: file not found: "${displayPath}" (no files modified)`;
            }
            return `Error: ${err instanceof Error ? err.message : String(err)} (no files modified)`;
          }

          let linesRemoved = 0;
          if (fp.hunks.length > 0) {
            try {
              const applied = applyHunksInMemory(displayPath, existingContent, fp.hunks);
              if (applied.linesRemaining !== 0) {
                return `Error: delete patch for "${displayPath}" does not remove all lines of the file (no files modified)`;
              }
              linesRemoved = applied.linesRemoved;
            } catch (err) {
              return `Error: ${err instanceof Error ? err.message : String(err)} (no files modified)`;
            }
          } else {
            linesRemoved =
              existingContent.length === 0
                ? 0
                : (existingContent.endsWith("\n")
                    ? existingContent.slice(0, -1)
                    : existingContent
                  ).split("\n").length;
          }

          stagedOps.push({
            displayPath,
            resolved,
            action: "deleted",
            hunksApplied: fp.hunks.length,
            linesAdded: 0,
            linesRemoved,
          });
        } else {
          // Modify existing file
          if (fp.hunks.length === 0) {
            return `Error: patch for "${displayPath}" contains no hunks (no files modified)`;
          }
          let existingContent: string;
          let mode: number;
          try {
            const stat = fs.statSync(resolved);
            if (!stat.isFile()) {
              return `Error: "${displayPath}" is not a file (no files modified)`;
            }
            if (stat.size > MAX_READ_BYTES) {
              return `Error: "${displayPath}" is too large (${stat.size} bytes, max ${MAX_READ_BYTES} bytes) (no files modified)`;
            }
            if (isBinary(resolved)) {
              return `Error: "${displayPath}" appears to be a binary file and cannot be patched (no files modified)`;
            }
            mode = stat.mode;
            existingContent = fs.readFileSync(resolved, "utf-8");
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === "ENOENT") {
              return `Error: file not found: "${displayPath}" (no files modified)`;
            }
            return `Error: ${err instanceof Error ? err.message : String(err)} (no files modified)`;
          }

          try {
            const applied = applyHunksInMemory(displayPath, existingContent, fp.hunks);
            stagedOps.push({
              displayPath,
              resolved,
              action: "modified",
              newContent: applied.content,
              mode,
              hunksApplied: fp.hunks.length,
              linesAdded: applied.linesAdded,
              linesRemoved: applied.linesRemoved,
            });
          } catch (err) {
            return `Error: ${err instanceof Error ? err.message : String(err)} (no files modified)`;
          }
        }
      }

      // Phase 3: Commit staged changes to disk with rollback on unexpected I/O failure
      const backups: Array<{
        resolved: string;
        existed: boolean;
        content?: Buffer;
        mode?: number;
      }> = [];

      try {
        for (const op of stagedOps) {
          if (op.action === "created") {
            backups.push({ resolved: op.resolved, existed: false });
            fs.mkdirSync(path.dirname(op.resolved), { recursive: true });
            const tmpPath = `${op.resolved}.helm-patch.${process.pid}.${Date.now()}`;
            try {
              fs.writeFileSync(tmpPath, op.newContent ?? "", "utf-8");
              fs.renameSync(tmpPath, op.resolved);
            } catch (err) {
              try {
                fs.unlinkSync(tmpPath);
              } catch {
                // ignore
              }
              throw err;
            }
          } else if (op.action === "modified") {
            backups.push({
              resolved: op.resolved,
              existed: true,
              content: fs.readFileSync(op.resolved),
              mode: op.mode,
            });
            const tmpPath = `${op.resolved}.helm-patch.${process.pid}.${Date.now()}`;
            try {
              fs.writeFileSync(tmpPath, op.newContent ?? "", {
                encoding: "utf-8",
                mode: op.mode,
              });
              fs.renameSync(tmpPath, op.resolved);
            } catch (err) {
              try {
                fs.unlinkSync(tmpPath);
              } catch {
                // ignore
              }
              throw err;
            }
          } else {
            const stat = fs.statSync(op.resolved);
            backups.push({
              resolved: op.resolved,
              existed: true,
              content: fs.readFileSync(op.resolved),
              mode: stat.mode,
            });
            fs.unlinkSync(op.resolved);
          }
        }
      } catch (err) {
        // Best-effort rollback of already-committed operations
        for (let idx = backups.length - 1; idx >= 0; idx--) {
          const b = backups[idx]!;
          try {
            if (b.existed && b.content !== undefined) {
              fs.writeFileSync(b.resolved, b.content, { mode: b.mode });
            } else if (!b.existed && fs.existsSync(b.resolved)) {
              fs.unlinkSync(b.resolved);
            }
          } catch {
            // ignore rollback error
          }
        }
        return `Error: failed to commit patch: ${err instanceof Error ? err.message : String(err)}`;
      }

      const files: ApplyPatchFileResult[] = stagedOps.map((op) => ({
        path: op.displayPath,
        action: op.action,
        hunksApplied: op.hunksApplied,
        linesAdded: op.linesAdded,
        linesRemoved: op.linesRemoved,
      }));

      return JSON.stringify({
        applied: true,
        files,
        filesChanged: files.length,
      });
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
  toolRuntime.register(createApplyPatchTool(opts));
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
  apply_patch: RiskLevel.HIGH,
};
