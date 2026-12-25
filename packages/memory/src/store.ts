// packages/memory/src/store.ts
import { randomBytes } from "node:crypto";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  readdirSync,
  unlinkSync,
  statSync,
  lstatSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, basename, dirname, sep } from "node:path";
import { matchesGlobs } from "./rules.js";
import { isDuplicateAutoMemory } from "./auto-memory.js";
import type {
  MemoryEntry,
  MemoryRule,
  MemoryLoadResult,
  MemoryScope,
  MemoryStoreOptions,
  AutoMemoryWrite,
} from "./types.js";

const DEFAULT_MAX_CHARS = 25 * 1024; // 25KB
const DEFAULT_MAX_LINES = 200;
const MAX_MEMORY_FILE_BYTES = 1024 * 1024; // 1MB hard cap per memory file

function userMemoryDir(): string {
  return resolve(homedir(), ".helm", "memory");
}

function projectMemoryDir(): string {
  return resolve(process.cwd(), ".helm", "memory");
}

function atomicWriteFile(filePath: string, content: string): void {
  ensureDir(dirname(filePath));
  const tmpName = `.${basename(filePath)}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
  const tmpPath = join(dirname(filePath), tmpName);
  try {
    writeFileSync(tmpPath, content, "utf-8");
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function isPathInsideRoot(rootReal: string, targetReal: string): boolean {
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  return targetReal === rootReal || targetReal.startsWith(prefix);
}

type SafeReadResult =
  | { status: "missing" }
  | { status: "ok"; content: string; mtimeMs: number }
  | { status: "error"; error: string };

/**
 * Safely read a memory file inside `rootDir`, guarding against:
 * - symlink escapes outside `rootDir` (and dangling/cyclic symlinks)
 * - non-regular files (directories, FIFOs, etc.)
 * - oversized files (> 1MB) before reading into memory
 * - binary files containing NUL bytes
 */
function readSafeMemoryFile(rootDir: string, filePath: string): SafeReadResult {
  try {
    lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "missing" };
    }
    return { status: "error", error: err instanceof Error ? err.message : String(err) };
  }

  let rootReal: string;
  try {
    rootReal = realpathSync(rootDir);
  } catch (err) {
    return { status: "error", error: err instanceof Error ? err.message : String(err) };
  }

  let fileReal: string;
  try {
    fileReal = realpathSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") {
      return {
        status: "error",
        error: `Symlink target cannot be resolved (${code}): ${filePath}`,
      };
    }
    return { status: "error", error: err instanceof Error ? err.message : String(err) };
  }

  if (!isPathInsideRoot(rootReal, fileReal)) {
    return {
      status: "error",
      error: `Symlink escapes memory directory: ${filePath}`,
    };
  }

  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(fileReal);
  } catch (err) {
    return { status: "error", error: err instanceof Error ? err.message : String(err) };
  }

  if (!st.isFile()) {
    return { status: "error", error: `Not a regular file: ${filePath}` };
  }

  if (st.size > MAX_MEMORY_FILE_BYTES) {
    return {
      status: "error",
      error: `Memory file exceeds maximum size (${st.size} > ${MAX_MEMORY_FILE_BYTES} bytes)`,
    };
  }

  let buf: Buffer;
  try {
    buf = readFileSync(fileReal);
  } catch (err) {
    return { status: "error", error: err instanceof Error ? err.message : String(err) };
  }

  if (buf.byteLength > MAX_MEMORY_FILE_BYTES) {
    return {
      status: "error",
      error: `Memory file exceeds maximum size (${buf.byteLength} > ${MAX_MEMORY_FILE_BYTES} bytes)`,
    };
  }

  if (buf.includes(0)) {
    return {
      status: "error",
      error: `Binary file skipped (contains NUL byte): ${filePath}`,
    };
  }

  return { status: "ok", content: buf.toString("utf-8"), mtimeMs: st.mtimeMs };
}

function sanitizeRuleFilename(rawName: unknown): string {
  const base = typeof rawName === "string" ? basename(rawName.trim()) : "";
  const cleaned = base
    .replace(/\0/g, "")
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/^\.+/, "");
  if (!cleaned || cleaned === ".md") {
    return "imported-rule.md";
  }
  return cleaned.endsWith(".md") ? cleaned : `${cleaned}.md`;
}

/**
 * Central memory store.
 *
 * Loads instruction, auto, and rule memories from disk.
 * Provides write, search, clear, export/import operations.
 */
export class MemoryStore {
  private userDir: string;
  private projectDir: string;
  private maxChars: number;
  private maxLines: number;
  private loaded: MemoryLoadResult | null = null;

  constructor(options: MemoryStoreOptions = {}) {
    this.userDir = options.userDir ?? userMemoryDir();
    this.projectDir = options.projectDir ?? projectMemoryDir();
    this.maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
    this.maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  }

  /** Load all memory files from disk. Returns cached result if already loaded. */
  load(): MemoryLoadResult {
    if (this.loaded) return this.loaded;

    const result: MemoryLoadResult = {
      instructions: [],
      auto: [],
      rules: [],
      totalLines: 0,
      errors: [],
    };

    // Load user-level memories
    this.loadFile(this.userDir, "user.md", "user", "instruction", result);
    // Load project-level memories
    this.loadFile(this.projectDir, "project.md", "project", "instruction", result);
    // Load auto memories
    this.loadFile(this.projectDir, "auto.md", "project", "auto", result);
    // Load rules from both user and project directories
    this.loadRulesFromDir(this.userDir, join(this.userDir, "rules"), result);
    this.loadRulesFromDir(this.projectDir, join(this.projectDir, "rules"), result);

    // Check size limits
    const totalChars = [...result.instructions, ...result.auto]
      .map((e) => e.content.length)
      .reduce((a, b) => a + b, 0);
    if (totalChars > this.maxChars) {
      result.errors.push({
        file: "(size check)",
        error: `Memory size ${totalChars} exceeds limit ${this.maxChars} characters`,
      });
    }
    if (result.totalLines > this.maxLines) {
      result.errors.push({
        file: "(size check)",
        error: `Memory lines ${result.totalLines} exceeds limit ${this.maxLines} lines`,
      });
    }

    this.loaded = result;
    return result;
  }

  /** Get instruction memories as a single string for system prompt injection. */
  getInstructionText(): string {
    const result = this.load();
    const parts: string[] = [];
    for (const entry of result.instructions) {
      if (entry.heading) {
        parts.push(`## ${entry.heading}`);
      }
      parts.push(entry.content);
    }
    return parts.join("\n\n").trim();
  }

  /** Get auto memories as a single string. */
  getAutoText(): string {
    const result = this.load();
    const parts: string[] = [];
    for (const entry of result.auto) {
      if (entry.heading) {
        parts.push(`## ${entry.heading}`);
      }
      parts.push(entry.content);
    }
    return parts.join("\n\n").trim();
  }

  /** Get rules matching a file path. */
  getRulesForFile(filePath: string): MemoryRule[] {
    const result = this.load();
    return result.rules.filter((rule) => matchesGlobs(filePath, rule.globs));
  }

  /** Write an auto-memory entry to project auto.md (atomic, deduplicated). */
  writeAutoMemory(write: AutoMemoryWrite): void {
    const content = write.content.trim();
    if (!content) return;

    const autoPath = join(this.projectDir, "auto.md");
    ensureDir(this.projectDir);

    const existing = existsSync(autoPath) ? readFileSync(autoPath, "utf-8") : "";
    if (existing.trim()) {
      const { body } = parseFrontmatter(existing);
      const existingBodies = splitSections(body)
        .map((s) => s.content.trim())
        .filter(Boolean);
      if (isDuplicateAutoMemory(existingBodies, content)) {
        return;
      }
    }

    const timestamp = new Date().toISOString().split("T")[0]!;
    const trimmedContext = write.context?.trim();
    const section = `\n\n### ${write.trigger}: ${timestamp}\n\n${content}${trimmedContext ? `\n\nContext: ${trimmedContext}` : ""}\n`;

    const next = appendWithFrontmatter(existing, "auto", this.getProjectName(), timestamp, section);
    atomicWriteFile(autoPath, next);
    this.loaded = null;
  }

  /** Write a project instruction memory (atomic). */
  writeProjectInstruction(content: string, heading?: string): void {
    const projectPath = join(this.projectDir, "project.md");
    ensureDir(this.projectDir);

    const existing = existsSync(projectPath) ? readFileSync(projectPath, "utf-8") : "";
    const timestamp = new Date().toISOString().split("T")[0]!;
    const section = heading ? `\n\n## ${heading}\n\n${content}\n` : `\n\n${content}\n`;

    const next = appendWithFrontmatter(existing, "instruction", this.getProjectName(), timestamp, section);
    atomicWriteFile(projectPath, next);
    this.loaded = null;
  }

  /** Search memory content, headings, rule descriptions, and globs (case-insensitive literal match). */
  search(keyword: string): Array<{ entry: MemoryEntry | MemoryRule; match: string }> {
    const trimmed = keyword.replace(/\r\n/g, "\n").trim();
    if (!trimmed) return [];

    const result = this.load();
    const lower = trimmed.toLowerCase();
    const matches: Array<{ entry: MemoryEntry | MemoryRule; match: string }> = [];

    for (const entry of [...result.instructions, ...result.auto]) {
      const heading = entry.heading ?? "";
      if (heading.toLowerCase().includes(lower)) {
        matches.push({ entry, match: heading });
        continue;
      }
      const lowerContent = entry.content.toLowerCase();
      const idx = lowerContent.indexOf(lower);
      if (idx !== -1) {
        matches.push({ entry, match: extractMatchSnippet(entry.content, lower, idx) });
      }
    }

    for (const rule of result.rules) {
      if (rule.description.toLowerCase().includes(lower)) {
        matches.push({ entry: rule, match: rule.description });
        continue;
      }
      const lowerContent = rule.content.toLowerCase();
      const idx = lowerContent.indexOf(lower);
      if (idx !== -1) {
        matches.push({ entry: rule, match: extractMatchSnippet(rule.content, lower, idx) });
        continue;
      }
      const matchedGlob = rule.globs.find((g) => g.toLowerCase().includes(lower));
      if (matchedGlob) {
        matches.push({ entry: rule, match: matchedGlob });
      }
    }

    return matches;
  }

  /**
   * Clear memory for a given scope:
   * - "session": clears in-memory cache
   * - "user": clears user.md and user rules
   * - "project": clears project.md, auto.md, and project rules
   * - "all": clears both user and project files
   */
  clear(scope: MemoryScope | "all"): void {
    this.loaded = null;

    if (scope === "project" || scope === "all") {
      const autoPath = join(this.projectDir, "auto.md");
      if (existsSync(autoPath)) {
        atomicWriteFile(autoPath, "");
      }
      const projectPath = join(this.projectDir, "project.md");
      if (existsSync(projectPath)) {
        atomicWriteFile(projectPath, "");
      }
      clearRulesDir(join(this.projectDir, "rules"));
    }

    if (scope === "user" || scope === "all") {
      const userPath = join(this.userDir, "user.md");
      if (existsSync(userPath)) {
        atomicWriteFile(userPath, "");
      }
      clearRulesDir(join(this.userDir, "rules"));
    }
  }

  /** Export all memory as a lossless markdown string preserving scopes and rule metadata. */
  exportAll(): string {
    const result = this.load();
    const parts: string[] = ["# Helm Memory Export\n"];

    if (result.instructions.length > 0) {
      parts.push("## Instructions\n");
      for (const entry of result.instructions) {
        const headingFlag = entry.heading === null ? " no-heading" : "";
        parts.push(`<!-- scope:${entry.scope} type:instruction${headingFlag} -->`);
        if (entry.heading) parts.push(`### ${entry.heading}`);
        parts.push(entry.content);
        parts.push("");
      }
    }

    if (result.auto.length > 0) {
      parts.push("## Auto Memory\n");
      for (const entry of result.auto) {
        const headingFlag = entry.heading === null ? " no-heading" : "";
        parts.push(`<!-- scope:${entry.scope} type:auto${headingFlag} -->`);
        if (entry.heading) parts.push(`### ${entry.heading}`);
        parts.push(entry.content);
        parts.push("");
      }
    }

    if (result.rules.length > 0) {
      parts.push("## Rules\n");
      const resolvedUserRulesPrefix = resolve(this.userDir, "rules") + sep;
      for (const rule of result.rules) {
        const ruleScope: "user" | "project" = resolve(rule.source).startsWith(resolvedUserRulesPrefix)
          ? "user"
          : "project";
        const metaJson = JSON.stringify({
          name: basename(rule.source),
          scope: ruleScope,
          description: rule.description,
          globs: rule.globs,
        }).replace(/>/g, "\\u003e");
        parts.push(`<!-- rule:${metaJson} -->`);
        parts.push(`### ${rule.description || basename(rule.source)}`);
        parts.push(rule.content);
        parts.push("");
      }
    }

    return parts.join("\n");
  }

  /**
   * Import memory from a markdown string.
   * Restores scopes, auto-memories, and rules losslessly when given a Helm Memory Export;
   * appends plain markdown directly to project.md otherwise.
   */
  importAll(content: string): void {
    const normalized = stripBom(content).replace(/\r\n/g, "\n");
    if (!normalized.trim()) return;

    const parsedExport = parseStructuredExport(normalized);
    if (parsedExport) {
      const timestamp = new Date().toISOString().split("T")[0]!;

      for (const entry of parsedExport.entries) {
        if (!entry.content.trim()) continue;
        if (entry.type === "auto") {
          const autoPath = join(this.projectDir, "auto.md");
          ensureDir(this.projectDir);
          const existing = existsSync(autoPath) ? readFileSync(autoPath, "utf-8") : "";
          const existingBodies = existing.trim()
            ? splitSections(parseFrontmatter(existing).body)
                .map((s) => s.content.trim())
                .filter(Boolean)
            : [];
          if (isDuplicateAutoMemory(existingBodies, entry.content)) {
            continue;
          }
          const section = entry.heading
            ? `\n\n### ${entry.heading}\n\n${entry.content}\n`
            : `\n\n${entry.content}\n`;
          const next = appendWithFrontmatter(existing, "auto", this.getProjectName(), timestamp, section);
          atomicWriteFile(autoPath, next);
        } else {
          const targetDir = entry.scope === "user" ? this.userDir : this.projectDir;
          const targetFile = entry.scope === "user" ? "user.md" : "project.md";
          const targetPath = join(targetDir, targetFile);
          ensureDir(targetDir);
          const existing = existsSync(targetPath) ? readFileSync(targetPath, "utf-8") : "";
          const section = entry.heading
            ? `\n\n## ${entry.heading}\n\n${entry.content}\n`
            : `\n\n${entry.content}\n`;
          const next = appendWithFrontmatter(existing, "instruction", this.getProjectName(), timestamp, section);
          atomicWriteFile(targetPath, next);
        }
      }

      for (const rule of parsedExport.rules) {
        const targetRulesDir =
          rule.scope === "user" ? join(this.userDir, "rules") : join(this.projectDir, "rules");
        ensureDir(targetRulesDir);
        const safeFile = sanitizeRuleFilename(rule.name);
        const rulePath = join(targetRulesDir, safeFile);
        const frontmatterLines = [
          "---",
          `description: ${JSON.stringify(rule.description)}`,
          `globs: ${JSON.stringify(rule.globs)}`,
          "---",
          "",
          rule.content,
          "",
        ];
        atomicWriteFile(rulePath, frontmatterLines.join("\n"));
      }

      this.loaded = null;
      return;
    }

    const projectPath = join(this.projectDir, "project.md");
    ensureDir(this.projectDir);

    const timestamp = new Date().toISOString().split("T")[0]!;
    const existing = existsSync(projectPath) ? readFileSync(projectPath, "utf-8") : "";
    const next = existing.trim()
      ? `${existing.trimEnd()}\n\n${normalized}`
      : `---\ntype: instruction\nproject: ${this.getProjectName()}\ncreated: ${timestamp}\nupdated: ${timestamp}\n---\n\n${normalized}`;
    atomicWriteFile(projectPath, next);

    this.loaded = null;
  }

  /** Get a summary of loaded memory. */
  summary(): { instructions: number; auto: number; rules: number; totalLines: number; errors: number } {
    const result = this.load();
    return {
      instructions: result.instructions.length,
      auto: result.auto.length,
      rules: result.rules.length,
      totalLines: result.totalLines,
      errors: result.errors.length,
    };
  }

  /** Force reload from disk on next access. */
  invalidate(): void {
    this.loaded = null;
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  private loadFile(
    dir: string,
    filename: string,
    scope: "user" | "project",
    defaultType: "instruction" | "auto",
    result: MemoryLoadResult,
  ): void {
    const filePath = join(dir, filename);
    const safe = readSafeMemoryFile(dir, filePath);
    if (safe.status === "missing") return;
    if (safe.status === "error") {
      result.errors.push({ file: filePath, error: safe.error });
      return;
    }

    try {
      const raw = safe.content;
      if (!raw.trim()) return;
      const mtimeMs = safe.mtimeMs;
      const lines = raw.replace(/\r\n/g, "\n").split("\n");
      result.totalLines += lines.length;

      const { frontmatter, body } = parseFrontmatter(raw);
      const entryType: "instruction" | "auto" =
        frontmatter.type === "auto" || frontmatter.type === "instruction"
          ? frontmatter.type
          : defaultType;
      const sections = splitSections(body);
      const seenHeadingCounts = new Map<string, number>();

      for (const section of sections) {
        const trimmedContent = section.content.trim();
        if (!trimmedContent) continue;

        const baseKey = section.heading ?? "root";
        const count = (seenHeadingCounts.get(baseKey) ?? 0) + 1;
        seenHeadingCounts.set(baseKey, count);
        const id = count === 1 ? `${filePath}#${baseKey}` : `${filePath}#${baseKey}#${count}`;

        const entry: MemoryEntry = {
          id,
          scope,
          type: entryType,
          source: filePath,
          heading: section.heading,
          content: trimmedContent,
          metadata: frontmatter,
          lastModified: mtimeMs,
        };
        if (entry.type === "auto") {
          result.auto.push(entry);
        } else {
          result.instructions.push(entry);
        }
      }
    } catch (err) {
      result.errors.push({
        file: filePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private loadRulesFromDir(
    parentDir: string,
    rulesDir: string,
    result: MemoryLoadResult,
  ): void {
    try {
      lstatSync(rulesDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      result.errors.push({
        file: rulesDir,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    try {
      const parentReal = realpathSync(parentDir);
      const rulesReal = realpathSync(rulesDir);
      if (!isPathInsideRoot(parentReal, rulesReal)) {
        result.errors.push({
          file: rulesDir,
          error: `Symlink escapes memory directory: ${rulesDir}`,
        });
        return;
      }

      const entries = readdirSync(rulesDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const entry of entries) {
        if ((!entry.isFile() && !entry.isSymbolicLink()) || !entry.name.endsWith(".md")) {
          continue;
        }
        const filePath = join(rulesDir, entry.name);
        const safe = readSafeMemoryFile(rulesReal, filePath);
        if (safe.status === "missing") continue;
        if (safe.status === "error") {
          result.errors.push({ file: filePath, error: safe.error });
          continue;
        }

        try {
          const raw = safe.content;
          const lines = raw.replace(/\r\n/g, "\n").split("\n");
          result.totalLines += lines.length;

          const { frontmatter, lists, body } = parseFrontmatter(raw);
          const globs = parseGlobsField(frontmatter.globs, lists.globs);

          result.rules.push({
            source: filePath,
            description: frontmatter.description ?? entry.name,
            globs,
            content: body.trim(),
          });
        } catch (err) {
          result.errors.push({
            file: filePath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      result.errors.push({
        file: rulesDir,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private getProjectName(): string {
    return basename(process.cwd());
  }
}

// ── Utility functions ───────────────────────────────────────────────────────

function stripBom(input: string): string {
  return input.startsWith("\uFEFF") ? input.slice(1) : input;
}

function extractMatchSnippet(content: string, lowerKeyword: string, idx: number): string {
  const lines = content.split("\n");
  const matchLine = lines.find((l) => l.toLowerCase().includes(lowerKeyword));
  if (matchLine !== undefined) {
    return matchLine.trim();
  }
  const start = Math.max(0, idx - 20);
  const end = Math.min(content.length, idx + lowerKeyword.length + 60);
  return content.slice(start, end).trim();
}

function unquoteYamlScalar(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Not a single quoted JSON string (e.g., comma-separated quoted items)
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    const inner = value.slice(1, -1);
    if (!inner.includes("'")) return inner;
  }
  return value;
}

/** Split comma-separated glob items while preserving commas inside `{a,b}` braces and quotes. */
function splitGlobsList(raw: string): string[] {
  const items: string[] = [];
  let current = "";
  let braceDepth = 0;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === "{") {
      braceDepth++;
      current += ch;
    } else if (ch === "}") {
      if (braceDepth > 0) braceDepth--;
      current += ch;
    } else if (ch === "," && braceDepth === 0) {
      const trimmed = unquoteYamlScalar(current.trim()).trim();
      if (trimmed) items.push(trimmed);
      current = "";
    } else {
      current += ch;
    }
  }

  const tail = unquoteYamlScalar(current.trim()).trim();
  if (tail) items.push(tail);
  return items;
}

interface ParsedExportEntry {
  scope: "user" | "project";
  type: "instruction" | "auto";
  heading: string | null;
  content: string;
}

interface ParsedExportRule {
  name: string;
  scope: "user" | "project";
  description: string;
  globs: string[];
  content: string;
}

function updateFenceState(
  line: string,
  state: { inFence: boolean; fenceChar: string; fenceLen: number },
): boolean {
  if (!state.inFence) {
    const openMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (openMatch) {
      const marker = openMatch[1]!;
      const info = openMatch[2] ?? "";
      // CommonMark: backtick fence info strings cannot contain backticks (excludes inline ```code```)
      if (marker[0] === "`" && info.includes("`")) {
        return false;
      }
      state.inFence = true;
      state.fenceChar = marker[0]!;
      state.fenceLen = marker.length;
      return true;
    }
    return false;
  }

  const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
  if (closeMatch) {
    const marker = closeMatch[1]!;
    if (marker[0] === state.fenceChar && marker.length >= state.fenceLen) {
      state.inFence = false;
      state.fenceChar = "";
      state.fenceLen = 0;
      return true;
    }
  }
  return false;
}

function parseStructuredExport(
  normalized: string,
): { entries: ParsedExportEntry[]; rules: ParsedExportRule[] } | null {
  const trimmedStart = normalized.trimStart();
  if (!trimmedStart.startsWith("# Helm Memory Export")) {
    return null;
  }

  const lines = trimmedStart.split("\n");
  const firstLine = lines[0]?.trim();
  if (firstLine !== "# Helm Memory Export") {
    return null;
  }

  const entries: ParsedExportEntry[] = [];
  const rules: ParsedExportRule[] = [];
  const fence = { inFence: false, fenceChar: "", fenceLen: 0 };

  type ActiveBlock =
    | {
        kind: "entry";
        scope: "user" | "project";
        type: "instruction" | "auto";
        noHeading: boolean;
        lines: string[];
      }
    | {
        kind: "rule";
        name: string;
        scope: "user" | "project";
        description: string;
        globs: string[];
        lines: string[];
      };

  let current: ActiveBlock | null = null;
  let sawMarker = false;

  const flush = () => {
    if (!current) return;
    // Trim leading/trailing empty lines
    const blockLines = [...current.lines];
    while (blockLines.length > 0 && blockLines[0]!.trim() === "") blockLines.shift();
    while (blockLines.length > 0 && blockLines[blockLines.length - 1]!.trim() === "") blockLines.pop();

    if (current.kind === "entry") {
      let heading: string | null = null;
      if (!current.noHeading && blockLines.length > 0 && blockLines[0]!.startsWith("### ")) {
        heading = blockLines.shift()!.slice(4).trim();
        while (blockLines.length > 0 && blockLines[0]!.trim() === "") blockLines.shift();
      }
      const body = blockLines.join("\n").trim();
      if (body) {
        entries.push({
          scope: current.scope,
          type: current.type,
          heading,
          content: body,
        });
      }
    } else {
      if (blockLines.length > 0 && blockLines[0]!.startsWith("### ")) {
        blockLines.shift();
        while (blockLines.length > 0 && blockLines[0]!.trim() === "") blockLines.shift();
      }
      rules.push({
        name: current.name,
        scope: current.scope,
        description: current.description,
        globs: current.globs,
        content: blockLines.join("\n").trim(),
      });
    }

    current = null;
  };

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const toggledFence = updateFenceState(line, fence);
    if (toggledFence || fence.inFence) {
      if (current) current.lines.push(line);
      continue;
    }

    const entryMatch = line.match(
      /^<!--\s*scope:(user|project|session)\s+type:(instruction|auto)(\s+no-heading)?\s*-->$/,
    );
    if (entryMatch) {
      flush();
      sawMarker = true;
      current = {
        kind: "entry",
        scope: entryMatch[1] === "user" ? "user" : "project",
        type: entryMatch[2] as "instruction" | "auto",
        noHeading: Boolean(entryMatch[3]),
        lines: [],
      };
      continue;
    }

    const ruleMatch = line.match(/^<!--\s*rule:(\{.*\})\s*-->$/);
    if (ruleMatch) {
      flush();
      sawMarker = true;
      try {
        const meta = JSON.parse(ruleMatch[1]!) as Record<string, unknown>;
        current = {
          kind: "rule",
          name: typeof meta.name === "string" ? meta.name : "imported-rule.md",
          scope: meta.scope === "user" ? "user" : "project",
          description: typeof meta.description === "string" ? meta.description : "",
          globs: Array.isArray(meta.globs)
            ? meta.globs.filter((g): g is string => typeof g === "string")
            : [],
          lines: [],
        };
      } catch {
        current = null;
      }
      continue;
    }

    if (/^## (?:Instructions|Auto Memory|Rules)\s*$/.test(line)) {
      flush();
      continue;
    }

    if (current) {
      current.lines.push(line);
    }
  }

  flush();

  // Accept either marker-bearing exports OR an empty "# Helm Memory Export" document
  if (sawMarker || trimmedStart.trim() === "# Helm Memory Export") {
    return { entries, rules };
  }
  return null;
}

function appendWithFrontmatter(
  existing: string,
  defaultType: "auto" | "instruction",
  projectName: string,
  timestamp: string,
  section: string,
): string {
  const normalized = stripBom(existing).replace(/\r\n/g, "\n");
  const fmMatch = normalized.match(/^---[ \t]*\n([\s\S]*?)^---[ \t]*(?:\n|$)([\s\S]*)$/m);
  if (fmMatch && fmMatch.index === 0) {
    let fm = fmMatch[1]!;
    if (/^updated:/m.test(fm)) {
      fm = fm.replace(/^updated:.*$/m, `updated: ${timestamp}`);
    } else if (fm.trim().length === 0) {
      fm = `updated: ${timestamp}\n`;
    } else {
      fm = `${fm.trimEnd()}\nupdated: ${timestamp}\n`;
    }
    if (!fm.endsWith("\n")) fm += "\n";
    const body = fmMatch[2]!.trimEnd();
    return `---\n${fm}---\n${body}${section}`;
  }
  const header = `---\ntype: ${defaultType}\nproject: ${projectName}\ncreated: ${timestamp}\nupdated: ${timestamp}\n---\n`;
  const trimmedExisting = normalized.trimEnd();
  return trimmedExisting ? `${header}\n${trimmedExisting}${section}` : `${header}${section.replace(/^\n+/, "\n")}`;
}

/** Parse YAML frontmatter (supporting BOM, CRLF, key:value, quoted scalars, and YAML list arrays). */
function parseFrontmatter(raw: string): {
  frontmatter: Record<string, string>;
  lists: Record<string, string[]>;
  body: string;
} {
  const normalized = stripBom(raw).replace(/\r\n/g, "\n");
  const frontmatter: Record<string, string> = {};
  const lists: Record<string, string[]> = {};

  const match = normalized.match(/^---[ \t]*\n([\s\S]*?)^---[ \t]*(?:\n|$)([\s\S]*)$/m);
  if (!match || match.index !== 0) {
    return { frontmatter, lists, body: normalized };
  }

  const yamlContent = match[1]!;
  const body = match[2]!.trim();

  let currentListKey: string | null = null;
  for (const rawLine of yamlContent.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (currentListKey && /^-\s+/.test(trimmed)) {
      const item = unquoteYamlScalar(trimmed.replace(/^-\s+/, "").trim());
      if (item) lists[currentListKey]!.push(item);
      continue;
    }

    currentListKey = null;
    const colonIdx = rawLine.indexOf(":");
    if (colonIdx !== -1) {
      const key = rawLine.slice(0, colonIdx).trim();
      const value = rawLine.slice(colonIdx + 1).trim();
      if (value === "") {
        lists[key] = [];
        currentListKey = key;
      } else {
        frontmatter[key] = unquoteYamlScalar(value);
      }
    }
  }

  return { frontmatter, lists, body };
}

function parseGlobsField(scalar: string | undefined, list: string[] | undefined): string[] {
  if (list && list.length > 0) return list;
  if (!scalar) return [];
  const trimmed = scalar.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .map((s) => s.trim());
      }
    } catch {
      // Fallback: strip brackets and split commas outside braces/quotes
      return splitGlobsList(trimmed.slice(1, -1));
    }
  }
  return splitGlobsList(trimmed);
}

/** Split markdown body into sections by headings, ignoring headings inside fenced code blocks. */
function splitSections(body: string): Array<{ heading: string | null; content: string }> {
  if (!body) return [{ heading: null, content: "" }];

  const sections: Array<{ heading: string | null; content: string }> = [];
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let currentHeading: string | null = null;
  let currentLines: string[] = [];
  const fence = { inFence: false, fenceChar: "", fenceLen: 0 };

  for (const line of lines) {
    const toggledFence = updateFenceState(line, fence);
    if (toggledFence || fence.inFence) {
      currentLines.push(line);
      continue;
    }

    const match = line.match(/^(#{1,3})\s+(.+)$/);
    if (match) {
      if (currentLines.length > 0 || currentHeading) {
        sections.push({
          heading: currentHeading,
          content: currentLines.join("\n"),
        });
      }
      currentHeading = match[2] ?? null;
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }

  if (currentLines.length > 0 || currentHeading) {
    sections.push({
      heading: currentHeading,
      content: currentLines.join("\n"),
    });
  }

  return sections;
}

function clearRulesDir(rulesDir: string): void {
  if (!existsSync(rulesDir)) return;
  try {
    for (const entry of readdirSync(rulesDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        try {
          unlinkSync(join(rulesDir, entry.name));
        } catch {
          // Non-fatal per file
        }
      }
    }
  } catch {
    // Non-fatal
  }
}

/** Ensure a directory exists. */
function ensureDir(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}
