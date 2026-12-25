// packages/cli/src/transcript.ts
import type { Theme } from "./theme.js";
import { displayWidth } from "./input-frame.js";

const WORK_VERBS = ["Cooked","Baked","Brewed","Simmered","Forged","Conjured","Pondered","Crafted"];

export function pickVerb(turnIndex: number): string {
  return WORK_VERBS[turnIndex % WORK_VERBS.length]!;
}

// ── Markdown rendering ──────────────────────────────────────────────────────

/**
 * Find the matching closing run of exactly `tickCount` backticks starting at
 * `startIdx` (right after the opening run). Returns the index of the closing
 * run, or -1 if unmatched before a blank line / end of text.
 */
function findClosingBackticks(text: string, startIdx: number, tickCount: number): number {
  let i = startIdx;
  while (i < text.length) {
    // Do not match inline code across paragraph breaks
    if (text[i] === "\n" && text[i + 1] === "\n") return -1;
    if (text[i] === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") run++;
      if (run === tickCount) return i;
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

/**
 * Find the matching closing `**` starting at `startIdx`, skipping over any
 * inline code spans and stopping at paragraph breaks (`\n\n`).
 */
function findClosingBold(text: string, startIdx: number): number {
  let i = startIdx;
  while (i < text.length) {
    if (text[i] === "\n" && text[i + 1] === "\n") return -1;
    if (text[i] === "`") {
      let tickCount = 0;
      while (i + tickCount < text.length && text[i + tickCount] === "`") tickCount++;
      const close = findClosingBackticks(text, i + tickCount, tickCount);
      if (close !== -1) {
        i = close + tickCount;
        continue;
      }
      i += tickCount;
      continue;
    }
    if (text.startsWith("**", i)) {
      if (i === startIdx) return -1; // empty **** is not bold
      return i;
    }
    i++;
  }
  return -1;
}

function extractInlineCode(raw: string, tickCount: number): string {
  // Per CommonMark: strip one leading and one trailing space when multi-backtick
  // span begins and ends with space (and is not all spaces).
  if (
    tickCount >= 2 &&
    raw.length >= 2 &&
    raw.startsWith(" ") &&
    raw.endsWith(" ") &&
    !/^ +$/.test(raw)
  ) {
    return raw.slice(1, -1);
  }
  return raw;
}

/** Render inline markdown (`code`, ``nested `code` ``, **bold**, **bold `code`**). */
function renderInlineMd(text: string, theme: Theme, insideBold = false): string {
  let out = "";
  let buf = "";
  let i = 0;

  const flushBuf = () => {
    if (!buf) return;
    out += insideBold ? theme.bold(buf) : buf;
    buf = "";
  };

  while (i < text.length) {
    if (text[i] === "`") {
      let tickCount = 0;
      while (i + tickCount < text.length && text[i + tickCount] === "`") tickCount++;
      const close = findClosingBackticks(text, i + tickCount, tickCount);
      if (close !== -1) {
        flushBuf();
        const code = extractInlineCode(text.slice(i + tickCount, close), tickCount);
        out += theme.dim(code);
        i = close + tickCount;
        continue;
      }
      buf += text.slice(i, i + tickCount);
      i += tickCount;
      continue;
    }

    if (!insideBold && text.startsWith("**", i)) {
      const close = findClosingBold(text, i + 2);
      if (close !== -1) {
        flushBuf();
        out += renderInlineMd(text.slice(i + 2, close), theme, true);
        i = close + 2;
        continue;
      }
    }

    buf += text[i]!;
    i++;
  }

  flushBuf();
  return out;
}

const TABLE_SEP_RE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$/;
const TABLE_SINGLE_COL_SEP_RE = /^\s*\|\s*:?-{1,}:?\s*\|\s*$/;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (trimmed[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += trimmed[i]!;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function padDisplay(str: string, width: number): string {
  const gap = width - displayWidth(str);
  return gap > 0 ? str + " ".repeat(gap) : str;
}

function tryParseTable(src: string, startIdx: number, theme: Theme): { rendered: string; nextIdx: number } | null {
  const firstNl = src.indexOf("\n", startIdx);
  if (firstNl === -1) return null;
  const headerLine = src.slice(startIdx, firstNl);
  if (!headerLine.includes("|")) return null;

  const secondStart = firstNl + 1;
  const secondNl = src.indexOf("\n", secondStart);
  const sepLine = secondNl === -1 ? src.slice(secondStart) : src.slice(secondStart, secondNl);
  const isSep =
    TABLE_SEP_RE.test(sepLine) ||
    (TABLE_SINGLE_COL_SEP_RE.test(sepLine) && /^\s*\|.*\|\s*$/.test(headerLine));
  if (!isSep) return null;

  const headerCells = splitTableRow(headerLine);
  const bodyRows: string[][] = [];
  let pos = secondNl === -1 ? src.length : secondNl + 1;

  while (pos < src.length) {
    const nl = src.indexOf("\n", pos);
    const line = nl === -1 ? src.slice(pos) : src.slice(pos, nl);
    if (!line.trim() || !line.includes("|")) break;
    bodyRows.push(splitTableRow(line));
    pos = nl === -1 ? src.length : nl + 1;
  }

  const colCount = Math.max(
    headerCells.length,
    ...bodyRows.map((r) => r.length),
  );
  const renderedHeader = Array.from({ length: colCount }, (_, c) =>
    renderInlineMd(headerCells[c] ?? "", theme, true),
  );
  const renderedBodies = bodyRows.map((row) =>
    Array.from({ length: colCount }, (_, c) => renderInlineMd(row[c] ?? "", theme, false)),
  );

  const colWidths = Array.from({ length: colCount }, (_, c) => {
    let max = Math.max(1, displayWidth(renderedHeader[c]!));
    for (const r of renderedBodies) {
      max = Math.max(max, displayWidth(r[c]!));
    }
    return max;
  });

  const divider = theme.dim(" │ ");
  const lines: string[] = [
    "  " + renderedHeader.map((cell, c) => padDisplay(cell, colWidths[c]!)).join(divider),
    "  " + theme.dim(colWidths.map((w) => "─".repeat(w)).join("─┼─")),
  ];
  for (const row of renderedBodies) {
    lines.push("  " + row.map((cell, c) => padDisplay(cell, colWidths[c]!)).join(divider));
  }

  const trailingNewline = pos < src.length ? "\n" : "";
  return { rendered: lines.join("\n") + trailingNewline, nextIdx: pos };
}

/**
 * Find the closing fence matching at least `fenceLen` backticks at line start.
 * Returns `{ codeEnd, nextIdx }` or null if unclosed.
 */
function findClosingFence(
  src: string,
  bodyStart: number,
  fenceLen: number,
): { codeEnd: number; nextIdx: number } | null {
  let pos = bodyStart;
  while (pos < src.length) {
    const nl = src.indexOf("\n", pos);
    const lineEnd = nl === -1 ? src.length : nl;
    const line = src.slice(pos, lineEnd);
    const m = line.match(/^[ ]{0,3}(`{3,})[ \t]*$/);
    if (m && m[1]!.length >= fenceLen) {
      const nextIdx = nl === -1 ? src.length : nl + 1;
      return { codeEnd: pos, nextIdx };
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return null;
}

export function renderMd(text: string, theme: Theme): string {
  const src = text.replace(/\r\n/g, "\n").replace(/\r/g, "");
  let out = "";
  let i = 0;

  while (i < src.length) {
    const atLineStart = i === 0 || src[i - 1] === "\n";

    // Fenced code block (3+ backticks, supports nested fences like ```` around ```)
    if (atLineStart) {
      const fenceMatch = src.slice(i).match(/^[ ]{0,3}(`{3,})([^\n]*)/);
      if (fenceMatch) {
        const fenceStr = fenceMatch[1]!;
        const fenceLen = fenceStr.length;
        const info = fenceMatch[2]!;
        const afterOpening = i + fenceMatch[0].length;

        // Case 1: standard multi-line fence (opening line followed by newline)
        if (src[afterOpening] === "\n") {
          const closed = findClosingFence(src, afterOpening + 1, fenceLen);
          if (closed) {
            const code = src.slice(afterOpening + 1, closed.codeEnd).replace(/\n$/, "");
            out += theme.dim("  │ " + code.replace(/\n/g, "\n  │ ")) + "\n";
            i = closed.nextIdx;
            continue;
          }
        } else if (info.includes(fenceStr)) {
          // Case 2: compact single-line fenced snippet like ```code```
          const endIdx = info.indexOf(fenceStr);
          const code = info.slice(0, endIdx);
          out += theme.dim("  │ " + code) + "\n";
          i = i + fenceMatch[0].length;
          if (src[i] === "\n") i++;
          continue;
        }
      }

      // GFM pipe table
      const table = tryParseTable(src, i, theme);
      if (table) {
        out += table.rendered;
        i = table.nextIdx;
        continue;
      }

      // Headings (# through ######)
      const heading = src.slice(i).match(/^(#{1,6})\s+([^\n]*)/);
      if (heading) {
        const prefix = i === 0 || out.endsWith("\n\n") ? "" : "\n";
        out += prefix + renderInlineMd(heading[2]!.trimEnd(), theme, true) + "\n";
        i += heading[0].length;
        if (src[i] === "\n") i++;
        continue;
      }

      // Unordered list items (- or *, optional indentation)
      const bullet = src.slice(i).match(/^([ ]{0,6})[-*] /);
      if (bullet) {
        out += `${bullet[1]}  • `;
        i += bullet[0].length;
        continue;
      }

      // Ordered list items (1. , optional indentation)
      const ordered = src.slice(i).match(/^([ ]{0,6})(\d+)\.\s/);
      if (ordered) {
        out += `${ordered[1]}  ${ordered[2]}. `;
        i += ordered[0].length;
        continue;
      }
    }

    // Inline code (supports single and multi-backtick spans like ``a `b` c``)
    if (src[i] === "`") {
      let tickCount = 0;
      while (i + tickCount < src.length && src[i + tickCount] === "`") tickCount++;
      const close = findClosingBackticks(src, i + tickCount, tickCount);
      if (close !== -1) {
        const code = extractInlineCode(src.slice(i + tickCount, close), tickCount);
        out += theme.dim(code);
        i = close + tickCount;
        continue;
      }
      out += src.slice(i, i + tickCount);
      i += tickCount;
      continue;
    }

    // Bold (**...**, supporting nested `code` inside bold)
    if (src.startsWith("**", i)) {
      const close = findClosingBold(src, i + 2);
      if (close !== -1) {
        out += renderInlineMd(src.slice(i + 2, close), theme, true);
        i = close + 2;
        continue;
      }
    }

    out += src[i]!;
    i++;
  }

  return out;
}

export function renderUserCard(message: string, theme: Theme): string {
  return theme.user("▸") + " " + message;
}

export function renderAssistantCard(content: string, durationMs: number, verb: string, theme: Theme): string {
  const body = renderMd(content.trim(), theme);
  const lines = body.split("\n").map((l, i) => i === 0 ? theme.assistant("●") + " " + l : "  " + l);
  const secs = Math.max(1, Math.round(durationMs / 1000));
  const footer = theme.dim(`✻ ${verb} for ${secs}s`);
  return lines.join("\n") + "\n" + footer;
}

// ── Tool cards & summaries ──────────────────────────────────────────────────

export interface ToolCardOptions {
  name: string;
  args?: Record<string, unknown>;
  success: boolean;
  durationMs: number;
  summary?: string;
}

const ARG_PRIORITY = [
  "path",
  "filePath",
  "file_path",
  "file",
  "taskId",
  "pattern",
  "command",
  "url",
  "query",
  "task",
  "dirPath",
  "dir",
  "todos",
  "edits",
  "patch",
  "name",
  "paths",
  "message",
  "action",
  "content",
] as const;

const PATH_KEYS = new Set(["path", "filePath", "file_path", "file"]);

function extractPatchPreview(patchText: string): string {
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of patchText.split(/\r?\n/)) {
    if (rawLine.startsWith("+++ ") || rawLine.startsWith("--- ")) {
      const rest = rawLine.slice(4).split("\t")[0]?.trim() ?? "";
      if (!rest || rest === "/dev/null") continue;
      const cleaned = rest.replace(/^[ab]\//, "");
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        targets.push(cleaned);
      }
    }
  }
  if (targets.length === 0) return patchText;
  if (targets.length === 1) return targets[0]!;
  return `${targets[0]!} (+${targets.length - 1} more)`;
}

function safeCompactJson(value: unknown): string | null {
  try {
    const out = JSON.stringify(value);
    return typeof out === "string" ? out : null;
  } catch {
    return null;
  }
}

function formatArrayArg(key: string, arr: unknown[]): string {
  const n = arr.length;
  if (key === "todos") {
    return `${n} ${n === 1 ? "todo" : "todos"}`;
  }
  if (key === "edits") {
    if (n === 0) return "0 edits";
    const first = arr[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
      const rec = first as Record<string, unknown>;
      const fp =
        typeof rec.filePath === "string" ? rec.filePath
          : typeof rec.file_path === "string" ? rec.file_path
            : typeof rec.path === "string" ? rec.path
              : "";
      if (fp) {
        return `${fp}, ${n} ${n === 1 ? "edit" : "edits"}`;
      }
    }
    return `${n} ${n === 1 ? "edit" : "edits"}`;
  }
  if (n === 0) return "[]";
  const allPrimitive = arr.every((v) => v === null || (typeof v !== "object" && typeof v !== "function"));
  if (allPrimitive) {
    const json = safeCompactJson(arr);
    if (json !== null && json.length <= 40) return json;
  }
  return `[${n} ${n === 1 ? "item" : "items"}]`;
}

function formatArgValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") {
    return key === "patch" ? extractPatchPreview(value) : value;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return formatArrayArg(key, value);
  }
  if (typeof value === "object") {
    return safeCompactJson(value) ?? "{...}";
  }
  return String(value);
}

/** Format tool args as a short parenthesized preview, like: read(src/app.ts) */
export function argsPreview(args: Record<string, unknown>): string {
  const entries = Object.entries(args);
  if (entries.length === 0) return "";
  const primary =
    ARG_PRIORITY.find((k) => k in args && args[k] !== undefined && args[k] !== null && args[k] !== "") ??
    ARG_PRIORITY.find((k) => k in args) ??
    entries.find(([, v]) => v !== undefined && v !== null)?.[0] ??
    entries[0]![0];
  let val = formatArgValue(primary, args[primary]);

  // Combine filePath + edits count for multi_edit-style payloads
  if (PATH_KEYS.has(primary) && Array.isArray(args.edits) && val) {
    const n = args.edits.length;
    val = `${val}, ${n} ${n === 1 ? "edit" : "edits"}`;
  }

  // Collapse multiline strings to first line + ellipsis; cap at 60 chars
  const singleLine = val.replace(/\r?\n[\s\S]*/, "…");
  const display = singleLine.length > 60 ? singleLine.slice(0, 59) + "…" : singleLine;
  return `(${display})`;
}

const MAX_SUMMARY_LEN = 80;

function truncateSummary(text: string, maxLen = MAX_SUMMARY_LEN): string {
  const single = text.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) return single;
  return single.slice(0, maxLen - 1) + "…";
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t) return t;
  }
  return "";
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Produce a crisp, human-readable 1-line summary for a completed tool call.
 * Understands Helm's built-in tool JSON payloads (`bash`, `bash_output`,
 * `bash_kill`, `apply_patch`, `git_status`, `git_diff`, `git_log`,
 * `git_branch`, `git_stage`, `git_commit`, `todo_write`, `todo_read`,
 * `read`, `write`, `edit`, `multi_edit`, `delete_file`, `ls`, `glob`,
 * `grep`, `web_fetch`) and falls back gracefully for custom/MCP/plain-text outputs.
 */
export function formatToolSummary(toolName: string, cleanedOutput: string): string {
  const trimmed = cleanedOutput.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("Error:")) {
    return truncateSummary(firstNonEmptyLine(trimmed));
  }

  let parsed: unknown = null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }
  }

  if (isRecord(parsed)) {
    switch (toolName) {
      case "bash": {
        if (parsed.background === true && typeof parsed.taskId === "string") {
          const pidPart = typeof parsed.pid === "number" ? ` (pid ${parsed.pid})` : "";
          const statusPart = typeof parsed.status === "string" ? ` [${parsed.status}]` : "";
          return truncateSummary(`started ${parsed.taskId}${pidPart}${statusPart}`);
        }
        if (typeof parsed.exitCode === "number") {
          const exitCode = parsed.exitCode;
          const stdout = typeof parsed.stdout === "string" ? parsed.stdout : "";
          const stderr = typeof parsed.stderr === "string" ? parsed.stderr : "";
          const preview = exitCode === 0
            ? (firstNonEmptyLine(stdout) || firstNonEmptyLine(stderr))
            : (firstNonEmptyLine(stderr) || firstNonEmptyLine(stdout));
          const tag = parsed.timedOut === true
            ? " (timed out)"
            : parsed.killed === true
              ? " (killed)"
              : "";
          const prefix = `exit ${exitCode}${tag}`;
          return truncateSummary(preview ? `${prefix}: ${preview}` : prefix);
        }
        break;
      }

      case "bash_output": {
        if (typeof parsed.id === "string" && typeof parsed.status === "string") {
          const statusDetail =
            typeof parsed.exitCode === "number"
              ? `${parsed.status}, exit ${parsed.exitCode}`
              : parsed.status;
          const stdout = typeof parsed.stdout === "string" ? parsed.stdout : "";
          const stderr = typeof parsed.stderr === "string" ? parsed.stderr : "";
          const preview = firstNonEmptyLine(stdout) || firstNonEmptyLine(stderr);
          const prefix = `${parsed.id} [${statusDetail}]`;
          return truncateSummary(preview ? `${prefix}: ${preview}` : prefix);
        }
        break;
      }

      case "bash_kill": {
        if (typeof parsed.taskId === "string" && typeof parsed.status === "string") {
          const pidPart = typeof parsed.pid === "number" ? ` (pid ${parsed.pid})` : "";
          return truncateSummary(`${parsed.taskId} ${parsed.status}${pidPart}`);
        }
        break;
      }

      case "apply_patch": {
        if (parsed.applied === true && Array.isArray(parsed.files)) {
          const files = parsed.files.filter(isRecord);
          const n = typeof parsed.filesChanged === "number" ? parsed.filesChanged : files.length;
          const base = `${n} ${n === 1 ? "file" : "files"} patched`;
          if (files.length === 0) return base;
          const details = files.slice(0, 3).map((f) => {
            const p = typeof f.path === "string" ? f.path : "?";
            const added = typeof f.linesAdded === "number" ? f.linesAdded : 0;
            const removed = typeof f.linesRemoved === "number" ? f.linesRemoved : 0;
            const action = typeof f.action === "string" ? f.action : "modified";
            if (action === "created") return `${p} (new +${added})`;
            if (action === "deleted") return `${p} (deleted -${removed})`;
            return `${p} +${added}/-${removed}`;
          });
          if (files.length > 3) details.push(`+${files.length - 3} more`);
          return truncateSummary(`${base}: ${details.join(", ")}`);
        }
        break;
      }

      case "git_branch": {
        if (parsed.action === "list" && Array.isArray(parsed.branches)) {
          const n = parsed.branches.length;
          const cur = typeof parsed.current === "string" && parsed.current ? ` (current: ${parsed.current})` : "";
          return truncateSummary(`${n} ${n === 1 ? "branch" : "branches"}${cur}`);
        }
        if (parsed.action === "create" && typeof parsed.branch === "string") {
          return truncateSummary(`created branch ${parsed.branch}`);
        }
        if (parsed.action === "checkout" && typeof parsed.branch === "string") {
          return truncateSummary(`checked out ${parsed.branch}`);
        }
        break;
      }

      case "git_stage": {
        if (Array.isArray(parsed.staged)) {
          const files = parsed.staged.filter((f): f is string => typeof f === "string");
          const n = files.length;
          if (n === 0) return "staged 0 files";
          return truncateSummary(
            `staged ${n} ${n === 1 ? "file" : "files"} (${files[0]!}${n > 1 ? ", …" : ""})`,
          );
        }
        break;
      }

      case "git_commit": {
        if (parsed.committed === true) {
          const shortHash =
            typeof parsed.shortHash === "string" && parsed.shortHash
              ? parsed.shortHash
              : typeof parsed.hash === "string"
                ? parsed.hash.slice(0, 7)
                : "";
          const msg = typeof parsed.message === "string" ? parsed.message : "";
          const fileCount = Array.isArray(parsed.files) ? parsed.files.length : 0;
          const countPart = fileCount > 0 ? ` (${fileCount} ${fileCount === 1 ? "file" : "files"})` : "";
          return truncateSummary(
            `committed ${shortHash}${msg ? ` "${msg}"` : ""}${countPart}`.trim(),
          );
        }
        break;
      }

      case "git_status": {
        const parts: string[] = [];
        const branch = typeof parsed.branch === "string" ? parsed.branch : "";
        if (branch) parts.push(`branch=${branch}`);
        const staged = Array.isArray(parsed.staged) ? parsed.staged.length : 0;
        const unstaged = Array.isArray(parsed.unstaged) ? parsed.unstaged.length : 0;
        const modified = Array.isArray(parsed.modified) ? parsed.modified.length : 0;
        const untracked = Array.isArray(parsed.untracked) ? parsed.untracked.length : 0;
        const totalMod = unstaged + modified;
        if (parsed.clean === true || (staged === 0 && totalMod === 0 && untracked === 0)) {
          parts.push("clean");
        } else {
          if (staged > 0) parts.push(`${staged} staged`);
          if (totalMod > 0) parts.push(`${totalMod} modified`);
          if (untracked > 0) parts.push(`${untracked} untracked`);
        }
        if (typeof parsed.ahead === "number" && parsed.ahead > 0) parts.push(`ahead ${parsed.ahead}`);
        if (typeof parsed.behind === "number" && parsed.behind > 0) parts.push(`behind ${parsed.behind}`);
        if (parts.length > 0) return truncateSummary(parts.join(", "));
        break;
      }

      case "git_diff": {
        if (typeof parsed.diff === "string") {
          const staged = parsed.staged === true;
          const filePath = typeof parsed.filePath === "string" ? parsed.filePath : "";
          if (!parsed.diff.trim()) {
            return staged ? "no staged changes" : "no changes";
          }
          let added = 0;
          let removed = 0;
          for (const line of parsed.diff.split("\n")) {
            if (line.startsWith("+") && !line.startsWith("+++")) added++;
            else if (line.startsWith("-") && !line.startsWith("---")) removed++;
          }
          const prefix = filePath ? `${filePath}: ` : "";
          const suffix = parsed.truncated === true ? " (truncated)" : "";
          return truncateSummary(`${prefix}+${added}/-${removed} lines${suffix}`);
        }
        break;
      }

      case "git_log": {
        if (Array.isArray(parsed.commits)) {
          const commits = parsed.commits;
          if (commits.length === 0) return "0 commits";
          const latest = isRecord(commits[0]) ? commits[0] : null;
          const hash = latest
            ? (typeof latest.shortHash === "string" && latest.shortHash
                ? latest.shortHash
                : typeof latest.hash === "string"
                  ? latest.hash.slice(0, 7)
                  : "")
            : "";
          const msg = latest
            ? (typeof latest.subject === "string"
                ? latest.subject
                : typeof latest.message === "string"
                  ? latest.message
                  : "")
            : "";
          const countLabel = `${commits.length} ${commits.length === 1 ? "commit" : "commits"}`;
          const latestDetail = [hash, msg].filter(Boolean).join(" ");
          return truncateSummary(latestDetail ? `${countLabel}, latest ${latestDetail}` : countLabel);
        }
        break;
      }

      case "todo_write":
      case "todo_read": {
        let total = 0;
        let completed = 0;
        let inProgress = 0;
        let pending = 0;
        let cancelled = 0;

        if (isRecord(parsed.summary) && typeof parsed.summary.total === "number") {
          total = parsed.summary.total;
          completed = typeof parsed.summary.completed === "number" ? parsed.summary.completed : 0;
          inProgress = typeof parsed.summary.in_progress === "number" ? parsed.summary.in_progress : 0;
          pending = typeof parsed.summary.pending === "number" ? parsed.summary.pending : 0;
          cancelled = typeof parsed.summary.cancelled === "number" ? parsed.summary.cancelled : 0;
        } else if (Array.isArray(parsed.todos)) {
          total = parsed.todos.length;
          for (const item of parsed.todos) {
            if (!isRecord(item)) continue;
            if (item.status === "completed") completed++;
            else if (item.status === "in_progress") inProgress++;
            else if (item.status === "pending") pending++;
            else if (item.status === "cancelled") cancelled++;
          }
        } else {
          break;
        }

        if (total === 0) return "0 todos";
        const parts = [`${completed}/${total} completed`];
        if (inProgress > 0) parts.push(`${inProgress} in progress`);
        else if (pending > 0) parts.push(`${pending} pending`);
        if (cancelled > 0) parts.push(`${cancelled} cancelled`);
        return truncateSummary(parts.join(", "));
      }

      case "read": {
        if (typeof parsed.totalLines === "number") {
          const p = typeof parsed.path === "string" ? parsed.path : "";
          const content = typeof parsed.content === "string" ? parsed.content : "";
          const shown = content.length === 0 ? 0 : content.split("\n").length;
          const lineInfo = shown > 0 && shown < parsed.totalLines
            ? `${shown}/${parsed.totalLines} lines`
            : `${parsed.totalLines} ${parsed.totalLines === 1 ? "line" : "lines"}`;
          return truncateSummary(p ? `${p} (${lineInfo})` : lineInfo);
        }
        break;
      }

      case "write": {
        if (typeof parsed.bytesWritten === "number") {
          const p = typeof parsed.path === "string" ? parsed.path : "";
          const unit = parsed.bytesWritten === 1 ? "byte" : "bytes";
          return truncateSummary(p ? `${p} (${parsed.bytesWritten} ${unit})` : `${parsed.bytesWritten} ${unit}`);
        }
        break;
      }

      case "edit": {
        if (typeof parsed.replaced === "boolean") {
          const p = typeof parsed.path === "string" ? parsed.path : "";
          const count = typeof parsed.matchCount === "number" ? parsed.matchCount : 1;
          const detail = !parsed.replaced
            ? "no change"
            : count > 1
              ? `${count} replacements`
              : "replaced";
          return truncateSummary(p ? `${p} (${detail})` : detail);
        }
        break;
      }

      case "multi_edit": {
        if (typeof parsed.editsApplied === "number") {
          const p = typeof parsed.path === "string" ? parsed.path : "";
          const n = parsed.editsApplied;
          const reps = typeof parsed.totalReplacements === "number" ? parsed.totalReplacements : 0;
          const base = `${n} ${n === 1 ? "edit" : "edits"}`;
          const detail = reps > n ? `${base}, ${reps} replacements` : base;
          return truncateSummary(p ? `${p} (${detail})` : detail);
        }
        break;
      }

      case "delete_file": {
        if (parsed.deleted === true) {
          const p = typeof parsed.path === "string" ? parsed.path : "";
          const kind = typeof parsed.type === "string" && parsed.type !== "file" ? ` (${parsed.type})` : "";
          return truncateSummary(`deleted ${p}${kind}`);
        }
        break;
      }

      case "ls": {
        if (Array.isArray(parsed.entries)) {
          const entries = parsed.entries;
          const n = entries.length;
          let dirs = 0;
          let files = 0;
          for (const e of entries) {
            if (!isRecord(e)) continue;
            if (e.type === "directory") dirs++;
            else if (e.type === "file") files++;
          }
          const base = `${n} ${n === 1 ? "entry" : "entries"}`;
          const breakdown: string[] = [];
          if (dirs > 0) breakdown.push(`${dirs} ${dirs === 1 ? "dir" : "dirs"}`);
          if (files > 0) breakdown.push(`${files} ${files === 1 ? "file" : "files"}`);
          return truncateSummary(breakdown.length > 0 ? `${base} (${breakdown.join(", ")})` : base);
        }
        break;
      }

      case "glob": {
        if (Array.isArray(parsed.matches) || typeof parsed.count === "number") {
          const matches = Array.isArray(parsed.matches) ? parsed.matches : [];
          const n = typeof parsed.count === "number" ? parsed.count : matches.length;
          const base = `${n} ${n === 1 ? "file" : "files"}`;
          if (n > 0 && typeof matches[0] === "string") {
            return truncateSummary(`${base} (${matches[0]}${n > 1 ? ", …" : ""})`);
          }
          return base;
        }
        break;
      }

      case "grep": {
        if (parsed.filesOnly === true && Array.isArray(parsed.files)) {
          const fileCount = typeof parsed.count === "number" ? parsed.count : parsed.files.length;
          const totalMatches = typeof parsed.totalMatches === "number" ? parsed.totalMatches : 0;
          const suffix = parsed.truncated === true ? " (truncated)" : "";
          if (fileCount === 0) return "0 files";
          return truncateSummary(
            `${fileCount} ${fileCount === 1 ? "file" : "files"} (${totalMatches} ${totalMatches === 1 ? "match" : "matches"})${suffix}`,
          );
        }
        if (Array.isArray(parsed.matches) || typeof parsed.count === "number") {
          const matches = Array.isArray(parsed.matches) ? parsed.matches : [];
          const n = typeof parsed.count === "number" ? parsed.count : matches.length;
          const suffix = parsed.truncated === true ? " (truncated)" : "";
          if (n === 0) return "0 matches";
          if (n === 1 && isRecord(matches[0]) && typeof matches[0].file === "string") {
            const loc = typeof matches[0].line === "number"
              ? `${matches[0].file}:${matches[0].line}`
              : matches[0].file;
            return truncateSummary(`1 match in ${loc}${suffix}`);
          }
          const files = new Set<string>();
          for (const m of matches) {
            if (isRecord(m) && typeof m.file === "string") files.add(m.file);
          }
          const filePart = files.size > 0
            ? ` in ${files.size} ${files.size === 1 ? "file" : "files"}`
            : "";
          return truncateSummary(`${n} matches${filePart}${suffix}`);
        }
        break;
      }

      case "web_fetch": {
        if (typeof parsed.status === "number") {
          const len = typeof parsed.text === "string" ? parsed.text.length : 0;
          const trunc = parsed.truncated === true ? ", truncated" : "";
          return truncateSummary(`HTTP ${parsed.status} (${len} chars${trunc})`);
        }
        break;
      }
    }

    // Generic JSON fallbacks for unknown/MCP/custom tools
    if (typeof parsed.editsApplied === "number") {
      return truncateSummary(`${String(parsed.path ?? "")} (${parsed.editsApplied} edits)`);
    }
    if (parsed.deleted === true) {
      return truncateSummary(`deleted ${String(parsed.path ?? "")}`);
    }
    if (typeof parsed.replaced === "boolean") {
      return truncateSummary(String(parsed.path ?? ""));
    }
    if (typeof parsed.bytesWritten === "number") {
      return truncateSummary(`${String(parsed.path ?? "")} (${parsed.bytesWritten} bytes)`);
    }
    if (typeof parsed.content === "string") {
      return truncateSummary(firstNonEmptyLine(parsed.content));
    }
    if (Array.isArray(parsed.entries)) {
      return `${parsed.entries.length} entries`;
    }
    if (Array.isArray(parsed.matches)) {
      return `${parsed.matches.length} matches`;
    }
  }

  return truncateSummary(firstNonEmptyLine(trimmed));
}

/**
 * Render a completed tool call as a single line:
 *   ⚙ toolName(args)   ✓  [42ms]
 *   └ result summary
 */
export function renderToolCard(opts: ToolCardOptions, theme: Theme): string {
  const { name, args, success, durationMs, summary } = opts;
  const icon = success ? theme.success("✓") : theme.error("✗");
  const ms = durationMs < 1000 ? `${durationMs}ms` : `${(durationMs / 1000).toFixed(1)}s`;
  const argStr = args ? argsPreview(args) : "";
  const header = theme.tool("⚙ " + name) + theme.dim(argStr) + "   " + icon + "  " + theme.dim(`[${ms}]`);
  if (!summary) return header;
  return header + "\n" + theme.dim("  └ " + summary);
}

export function renderToolResultCollapsed(lines: number, theme: Theme): string {
  return theme.dim(`└ 共 ${lines} 行 — 输入 /expand 查看全部`);
}

export function renderErrorCard(message: string, theme: Theme): string {
  return theme.error("✗") + " " + theme.error(message);
}

export function renderApprovalPrompt(toolName: string, args: string, riskLevel: string, theme: Theme): string {
  return [
    theme.warning("⚠ 需要权限确认"),
    `  ${theme.tool(toolName)}(${args})  ${theme.error(`[${riskLevel}]`)}`,
    `  Allow? [y/N]`,
  ].join("\n");
}

export function renderSystemNotice(message: string, theme: Theme): string {
  return theme.info("ℹ") + " " + theme.textMuted(message);
}

