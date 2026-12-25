import * as fs from "node:fs";
import * as path from "node:path";
import type { WorkspaceGuard } from "@helm/runtime";
import { isBinary } from "./sanitize.js";

const DEFAULT_MAX_FILE_BYTES = 128 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024;
const HARD_MAX_READ_BYTES = 5 * 1024 * 1024;

// Preceded by start-of-string, whitespace, or opening delimiter so emails like
// user@example.com never match. Supports:
//   - double-quoted paths with spaces: @"my folder/file name.ts":10-20
//   - single-quoted paths with spaces: @'docs/my notes.md':5
//   - unquoted paths with optional backslash-escaped spaces: @src/a\ b.ts:1-3
const MENTION_RE =
  /(?:^|[\s(\[{<])@(?:"([^"]+)"(?::(\d+)(?:-(\d+))?)?|'([^']+)'(?::(\d+)(?:-(\d+))?)?|((?:\\ |[^\s,:;()[\]{}'"`<>])+(?::\d+(?:-\d+)?)?))/g;

const TRAILING_PUNCT_RE = /[.?!。，；：]+$/;

export interface FileAttachment {
  ref: string;
  path: string;
  lines: number;
}

export interface ExpandMentionsResult {
  expandedPrompt: string;
  attachments: FileAttachment[];
  warnings: string[];
}

export interface ExpandMentionsOptions {
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

function stripTrailingPunctuation(token: string): string {
  // Preserve pure "." / ".." and paths ending in "/." or "/.."
  if (token === "." || token === ".." || token.endsWith("/.") || token.endsWith("/..")) {
    return token;
  }
  const stripped = token.replace(TRAILING_PUNCT_RE, "");
  return stripped || token;
}

function escapeXmlAttr(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

function splitFileLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

export function expandFileMentions(
  input: string,
  guard: WorkspaceGuard,
  opts: ExpandMentionsOptions = {},
): ExpandMentionsResult {
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const hardReadLimit = Math.max(HARD_MAX_READ_BYTES, maxFileBytes * 8);

  const attachments: FileAttachment[] = [];
  const warnings: string[] = [];
  const blocks: string[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_RE.exec(input)) !== null) {
    let rawPath: string;
    let startLine: number | undefined;
    let endLine: number | undefined;
    let rawRef: string;

    if (match[1] !== undefined) {
      // Double-quoted path: @"path with spaces"[:start[-end]]
      rawPath = match[1];
      if (match[2] !== undefined) {
        startLine = Number.parseInt(match[2], 10);
        endLine = match[3] !== undefined ? Number.parseInt(match[3], 10) : startLine;
      }
      const rangeSuffix = startLine !== undefined
        ? (endLine !== undefined && endLine !== startLine ? `:${startLine}-${endLine}` : `:${startLine}`)
        : "";
      rawRef = `${rawPath}${rangeSuffix}`;
    } else if (match[4] !== undefined) {
      // Single-quoted path: @'path with spaces'[:start[-end]]
      rawPath = match[4];
      if (match[5] !== undefined) {
        startLine = Number.parseInt(match[5], 10);
        endLine = match[6] !== undefined ? Number.parseInt(match[6], 10) : startLine;
      }
      const rangeSuffix = startLine !== undefined
        ? (endLine !== undefined && endLine !== startLine ? `:${startLine}-${endLine}` : `:${startLine}`)
        : "";
      rawRef = `${rawPath}${rangeSuffix}`;
    } else {
      const cleaned = stripTrailingPunctuation(match[7] ?? "");
      if (!cleaned) continue;
      const rangeMatch = cleaned.match(/^(.*?):(\d+)(?:-(\d+))?$/);
      const unescapedPath = (rangeMatch ? rangeMatch[1]! : cleaned).replace(/\\ /g, " ");
      rawPath = unescapedPath;
      startLine = rangeMatch ? Number.parseInt(rangeMatch[2]!, 10) : undefined;
      endLine = rangeMatch
        ? (rangeMatch[3] !== undefined ? Number.parseInt(rangeMatch[3], 10) : startLine)
        : undefined;
      rawRef = cleaned.replace(/\\ /g, " ");
    }

    if (!rawPath || seen.has(rawRef)) continue;
    seen.add(rawRef);

    let resolved: string;
    try {
      resolved = guard.validate(rawPath);
    } catch (err) {
      warnings.push(`Blocked @${rawRef}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    if (!fs.existsSync(resolved)) {
      warnings.push(`Skipped @${rawRef}: file not found`);
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch (err) {
      warnings.push(`Skipped @${rawRef}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    const relPath = path.relative(guard.root, resolved) || ".";
    const safeRelAttr = escapeXmlAttr(relPath);

    if (stat.isDirectory()) {
      try {
        const entries = fs
          .readdirSync(resolved, { withFileTypes: true })
          .sort((a, b) => a.name.localeCompare(b.name))
          .slice(0, 200)
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
        const listing = entries.join("\n");
        const bytes = Buffer.byteLength(listing, "utf-8");
        if (totalBytes + bytes > maxTotalBytes) {
          warnings.push(`Skipped @${rawRef}: total attachment size limit exceeded`);
          continue;
        }
        totalBytes += bytes;
        attachments.push({ ref: rawRef, path: relPath, lines: entries.length });
        blocks.push(
          `<attached_file path="${safeRelAttr}" lines="dir(${entries.length})">\n${listing}\n</attached_file>`,
        );
      } catch (err) {
        warnings.push(`Skipped @${rawRef}: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }

    if (!stat.isFile()) {
      warnings.push(`Skipped @${rawRef}: not a regular file`);
      continue;
    }

    if (stat.size > maxFileBytes && startLine === undefined) {
      warnings.push(`Skipped @${rawRef}: file exceeds ${maxFileBytes} bytes`);
      continue;
    }
    if (stat.size > hardReadLimit) {
      warnings.push(`Skipped @${rawRef}: file exceeds maximum readable size (${hardReadLimit} bytes)`);
      continue;
    }

    try {
      const buf = fs.readFileSync(resolved);
      if (isBinary(buf)) {
        warnings.push(`Skipped @${rawRef}: binary file`);
        continue;
      }
      const allLines = splitFileLines(buf.toString("utf-8"));
      let selected = allLines;
      let linesLabel = allLines.length === 0 ? "0-0" : `1-${allLines.length}`;
      if (startLine !== undefined) {
        const s = Math.max(1, startLine);
        if (allLines.length === 0 || s > allLines.length) {
          warnings.push(
            `Skipped @${rawRef}: start line ${s} exceeds file length (${allLines.length} lines)`,
          );
          continue;
        }
        const e = Math.min(allLines.length, Math.max(s, endLine ?? s));
        selected = allLines.slice(s - 1, e);
        linesLabel = `${s}-${e}`;
      }
      const body = selected.join("\n");
      const bytes = Buffer.byteLength(body, "utf-8");
      if (bytes > maxFileBytes) {
        warnings.push(`Skipped @${rawRef}: selection exceeds ${maxFileBytes} bytes`);
        continue;
      }
      if (totalBytes + bytes > maxTotalBytes) {
        warnings.push(`Skipped @${rawRef}: total attachment size limit exceeded`);
        continue;
      }
      totalBytes += bytes;
      attachments.push({ ref: rawRef, path: relPath, lines: selected.length });
      blocks.push(
        `<attached_file path="${safeRelAttr}" lines="${linesLabel}">\n${body}\n</attached_file>`,
      );
    } catch (err) {
      warnings.push(`Skipped @${rawRef}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const expandedPrompt =
    blocks.length > 0 ? `${input}\n\n${blocks.join("\n\n")}` : input;
  return { expandedPrompt, attachments, warnings };
}

