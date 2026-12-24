// packages/memory/src/store.ts
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, basename } from "node:path";
import { matchesGlobs } from "./rules.js";
import type {
  MemoryEntry,
  MemoryRule,
  MemoryLoadResult,
  MemoryStoreOptions,
  AutoMemoryWrite,
} from "./types.js";

const DEFAULT_MAX_CHARS = 25 * 1024; // 25KB
const DEFAULT_MAX_LINES = 200;

function userMemoryDir(): string {
  return resolve(homedir(), ".helm", "memory");
}

function projectMemoryDir(): string {
  return resolve(process.cwd(), ".helm", "memory");
}

function atomicWriteFile(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, content, "utf-8");
  renameSync(tmpPath, filePath);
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
    this.loadRulesFromDir(join(this.userDir, "rules"), result);
    this.loadRulesFromDir(join(this.projectDir, "rules"), result);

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

  /** Write an auto-memory entry to project auto.md (atomic). */
  writeAutoMemory(write: AutoMemoryWrite): void {
    const autoPath = join(this.projectDir, "auto.md");
    ensureDir(this.projectDir);

    const existing = existsSync(autoPath) ? readFileSync(autoPath, "utf-8") : "";
    const timestamp = new Date().toISOString().split("T")[0]!;
    const section = `\n\n### ${write.trigger}: ${timestamp}\n\n${write.content}${write.context ? `\n\nContext: ${write.context}` : ""}\n`;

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

  /** Search memory content, headings, and rule descriptions (case-insensitive). */
  search(keyword: string): Array<{ entry: MemoryEntry | MemoryRule; match: string }> {
    const trimmed = keyword.trim();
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
      if (entry.content.toLowerCase().includes(lower)) {
        const lines = entry.content.split("\n");
        const matchLine = lines.find((l) => l.toLowerCase().includes(lower));
        matches.push({ entry, match: matchLine?.trim() ?? entry.content.slice(0, 80) });
      }
    }

    for (const rule of result.rules) {
      if (rule.description.toLowerCase().includes(lower)) {
        matches.push({ entry: rule, match: rule.description });
        continue;
      }
      if (rule.content.toLowerCase().includes(lower)) {
        const lines = rule.content.split("\n");
        const matchLine = lines.find((l) => l.toLowerCase().includes(lower));
        matches.push({ entry: rule, match: matchLine?.trim() ?? rule.content.slice(0, 80) });
      }
    }

    return matches;
  }

  /** Clear memory for a given scope ("session" clears cache; "project" clears project files; "all" clears user + project). */
  clear(scope: "session" | "project" | "all"): void {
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

    if (scope === "all") {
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
        parts.push(`<!-- scope:${entry.scope} type:instruction -->`);
        if (entry.heading) parts.push(`### ${entry.heading}`);
        parts.push(entry.content);
        parts.push("");
      }
    }

    if (result.auto.length > 0) {
      parts.push("## Auto Memory\n");
      for (const entry of result.auto) {
        parts.push(`<!-- scope:${entry.scope} type:auto -->`);
        if (entry.heading) parts.push(`### ${entry.heading}`);
        parts.push(entry.content);
        parts.push("");
      }
    }

    if (result.rules.length > 0) {
      parts.push("## Rules\n");
      for (const rule of result.rules) {
        parts.push(`<!-- rule:${JSON.stringify({ name: basename(rule.source), description: rule.description, globs: rule.globs })} -->`);
        parts.push(`### ${rule.description || basename(rule.source)}`);
        parts.push(rule.content);
        parts.push("");
      }
    }

    return parts.join("\n");
  }

  /** Import memory from a markdown string (appends to project memory atomically). */
  importAll(content: string): void {
    const projectPath = join(this.projectDir, "project.md");
    ensureDir(this.projectDir);

    const timestamp = new Date().toISOString().split("T")[0]!;
    const existing = existsSync(projectPath) ? readFileSync(projectPath, "utf-8") : "";
    const next = existing
      ? `${existing}\n\n${content}`
      : `---\ntype: instruction\nproject: ${this.getProjectName()}\ncreated: ${timestamp}\nupdated: ${timestamp}\n---\n\n${content}`;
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
    if (!existsSync(filePath)) return;

    try {
      const raw = readFileSync(filePath, "utf-8");
      if (!raw.trim()) return;
      const lines = raw.replace(/\r\n/g, "\n").split("\n");
      result.totalLines += lines.length;

      const { frontmatter, body } = parseFrontmatter(raw);
      const entryType: "instruction" | "auto" =
        frontmatter.type === "auto" || frontmatter.type === "instruction"
          ? frontmatter.type
          : defaultType;
      const sections = splitSections(body);

      for (const section of sections) {
        const entry: MemoryEntry = {
          id: `${filePath}#${section.heading ?? "root"}`,
          scope,
          type: entryType,
          source: filePath,
          heading: section.heading,
          content: section.content.trim(),
          metadata: frontmatter,
          lastModified: Date.now(),
        };
        if (entry.content) {
          if (entry.type === "auto") {
            result.auto.push(entry);
          } else {
            result.instructions.push(entry);
          }
        }
      }
    } catch (err) {
      result.errors.push({
        file: filePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private loadRulesFromDir(rulesDir: string, result: MemoryLoadResult): void {
    if (!existsSync(rulesDir)) return;

    try {
      const entries = readdirSync(rulesDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const filePath = join(rulesDir, entry.name);

        try {
          const raw = readFileSync(filePath, "utf-8");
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

function appendWithFrontmatter(
  existing: string,
  defaultType: "auto" | "instruction",
  projectName: string,
  timestamp: string,
  section: string,
): string {
  const normalized = existing.replace(/\r\n/g, "\n");
  const fmMatch = normalized.match(/^---[ \t]*\n([\s\S]*?)^---[ \t]*(?:\n|$)([\s\S]*)$/m);
  if (fmMatch && fmMatch.index === 0) {
    let fm = fmMatch[1]!;
    if (/^updated:/m.test(fm)) {
      fm = fm.replace(/^updated:.*$/m, `updated: ${timestamp}`);
    } else {
      fm = `${fm.trimEnd()}\nupdated: ${timestamp}\n`;
    }
    return `---\n${fm}---\n${fmMatch[2]!}${section}`;
  }
  const header = `---\ntype: ${defaultType}\nproject: ${projectName}\ncreated: ${timestamp}\nupdated: ${timestamp}\n---\n`;
  return header + (normalized || "\n") + section;
}

/** Parse YAML frontmatter (supporting CRLF, key:value, and YAML list arrays). */
function parseFrontmatter(raw: string): {
  frontmatter: Record<string, string>;
  lists: Record<string, string[]>;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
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
      const item = trimmed.replace(/^-\s+/, "").trim().replace(/^["']|["']$/g, "");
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
        frontmatter[key] = value;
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
        return parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((s) => s.trim());
      }
    } catch {
      // Fallback: strip brackets and split commas
      return trimmed
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    }
  }
  return trimmed
    .split(",")
    .map((g) => g.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

/** Split markdown body into sections by headings, ignoring headings inside fenced code blocks. */
function splitSections(body: string): Array<{ heading: string | null; content: string }> {
  if (!body) return [{ heading: null, content: "" }];

  const sections: Array<{ heading: string | null; content: string }> = [];
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let currentHeading: string | null = null;
  let currentLines: string[] = [];
  let inFence = false;
  let fenceChar = "";

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      currentLines.push(line);
      continue;
    }

    const match = !inFence ? line.match(/^(#{1,3})\s+(.+)$/) : null;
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
        unlinkSync(join(rulesDir, entry.name));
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
