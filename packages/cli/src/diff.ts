import type { Theme } from "./theme.js";

const MAX_LCS_LINES = 2000;
const MAX_LCS_CELLS = 1_000_000;

interface DiffOp {
  type: "equal" | "delete" | "insert";
  line: string;
  oldNo: number;
  newNo: number;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/**
 * Compute a unified diff string between two file contents using LCS.
 * Falls back to a concise summary hunk for very large files to avoid O(N*M) memory spikes.
 */
export function computeUnifiedDiff(
  oldText: string,
  newText: string,
  filePath = "file",
  contextLines = 3,
): string {
  if (oldText === newText) return "";

  const safeContext = Math.max(0, Math.floor(Number.isFinite(contextLines) ? contextLines : 3));
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  const header = [`--- a/${filePath}`, `+++ b/${filePath}`];

  if (
    oldLines.length > MAX_LCS_LINES ||
    newLines.length > MAX_LCS_LINES ||
    oldLines.length * newLines.length > MAX_LCS_CELLS
  ) {
    const oldRange = oldLines.length === 0 ? "0,0" : `1,${oldLines.length}`;
    const newRange = newLines.length === 0 ? "0,0" : `1,${newLines.length}`;
    return [
      ...header,
      `@@ -${oldRange} +${newRange} @@`,
      ` (diff summary: ${oldLines.length} line(s) → ${newLines.length} line(s))`,
    ].join("\n");
  }

  const m = oldLines.length;
  const n = newLines.length;

  // Build DP table using Int32Array for compact memory
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    const a = oldLines[i]!;
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (a === newLines[j]!) {
        dp[row + j] = dp[nextRow + j + 1]! + 1;
      } else {
        const down = dp[nextRow + j]!;
        const right = dp[row + j + 1]!;
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  // Reconstruct edit script
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i]! === newLines[j]!) {
      ops.push({ type: "equal", line: oldLines[i]!, oldNo: i + 1, newNo: j + 1 });
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
      ops.push({ type: "delete", line: oldLines[i]!, oldNo: i + 1, newNo: j + 1 });
      i++;
    } else {
      ops.push({ type: "insert", line: newLines[j]!, oldNo: i + 1, newNo: j + 1 });
      j++;
    }
  }
  while (i < m) {
    ops.push({ type: "delete", line: oldLines[i]!, oldNo: i + 1, newNo: j + 1 });
    i++;
  }
  while (j < n) {
    ops.push({ type: "insert", line: newLines[j]!, oldNo: i + 1, newNo: j + 1 });
    j++;
  }

  // Group change indices into hunks with contextLines
  const changeIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx]!.type !== "equal") changeIndices.push(idx);
  }
  if (changeIndices.length === 0) return "";

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - safeContext);
    const end = Math.min(ops.length - 1, idx + safeContext);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const out: string[] = [...header];
  for (const r of ranges) {
    const slice = ops.slice(r.start, r.end + 1);
    const first = slice[0]!;
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (const op of slice) {
      if (op.type === "equal") {
        oldCount++;
        newCount++;
        body.push(` ${op.line}`);
      } else if (op.type === "delete") {
        oldCount++;
        body.push(`-${op.line}`);
      } else {
        newCount++;
        body.push(`+${op.line}`);
      }
    }
    const oldStart = oldCount === 0 ? Math.max(0, first.oldNo - 1) : first.oldNo;
    const newStart = newCount === 0 ? Math.max(0, first.newNo - 1) : first.newNo;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }

  return out.join("\n");
}

/** Render a unified diff with theme colors and optional line truncation. */
export function renderUnifiedDiff(
  diffText: string,
  theme: Theme,
  maxLines = 40,
): string {
  if (!diffText.trim()) return "";
  const limit = Math.max(0, Math.floor(Number.isFinite(maxLines) ? maxLines : 40));
  const lines = diffText.replace(/\r\n/g, "\n").split("\n");
  const truncated = lines.length > limit;
  const visible = truncated ? lines.slice(0, limit) : lines;

  const rendered = visible.map((line) => {
    if (line.startsWith("+++") || line.startsWith("---")) {
      return theme.bold(line);
    }
    if (line.startsWith("@@")) {
      return theme.info(line);
    }
    if (line.startsWith("+")) {
      return theme.diffAdded(line);
    }
    if (line.startsWith("-")) {
      return theme.diffRemoved(line);
    }
    return theme.diffContext(line);
  });

  if (truncated) {
    rendered.push(theme.dim(`… (${lines.length - limit} more lines)`));
  }
  return rendered.join("\n");
}
