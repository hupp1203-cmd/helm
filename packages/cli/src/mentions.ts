import * as fs from "node:fs";
import * as path from "node:path";
import type { WorkspaceGuard } from "@helm/runtime";
import { isBinary } from "./sanitize.js";

const DEFAULT_MAX_FILE_BYTES = 128 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024;

// Preceded by start-of-string or whitespace so emails like user@example.com never match.
const MENTION_RE = /(?:^|\s)@([^\s,:;()[\]{}'"`]+(?::\d+(?:-\d+)?)?)/g;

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

export function expandFileMentions(
  input: string,
  guard: WorkspaceGuard,
  opts: ExpandMentionsOptions = {},
): ExpandMentionsResult {
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  const attachments: FileAttachment[] = [];
  const warnings: string[] = [];
  const blocks: string[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_RE.exec(input)) !== null) {
    const rawRef = match[1]!;
    if (!rawRef || seen.has(rawRef)) continue;
    seen.add(rawRef);

    const rangeMatch = rawRef.match(/^(.*?):(\d+)(?:-(\d+))?$/);
    const rawPath = rangeMatch ? rangeMatch[1]! : rawRef;
    const startLine = rangeMatch ? Number.parseInt(rangeMatch[2]!, 10) : undefined;
    const endLine = rangeMatch
      ? (rangeMatch[3] !== undefined ? Number.parseInt(rangeMatch[3], 10) : startLine)
      : undefined;

    if (!rawPath) continue;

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
          `<attached_file path="${relPath}" lines="dir(${entries.length})">\n${listing}\n</attached_file>`,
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

    try {
      const buf = fs.readFileSync(resolved);
      if (isBinary(buf)) {
        warnings.push(`Skipped @${rawRef}: binary file`);
        continue;
      }
      const allLines = buf.toString("utf-8").split(/\r?\n/);
      let selected = allLines;
      let linesLabel = `1-${allLines.length}`;
      if (startLine !== undefined) {
        const s = Math.max(1, startLine);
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
        `<attached_file path="${relPath}" lines="${linesLabel}">\n${body}\n</attached_file>`,
      );
    } catch (err) {
      warnings.push(`Skipped @${rawRef}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const expandedPrompt =
    blocks.length > 0 ? `${input}\n\n${blocks.join("\n\n")}` : input;
  return { expandedPrompt, attachments, warnings };
}
