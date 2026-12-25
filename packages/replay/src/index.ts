import { type RunEvent } from "@helm/core";
import * as fs from "node:fs";

// ── Types ─────────────────────────────────────────────────────────────────

export interface ReadWarning {
  line: number;
  message: string;
}

export interface ReadResult {
  events: RunEvent[];
  warnings: ReadWarning[];
}

export interface RunSummary {
  eventCounts: Record<string, number>;
  turnCount: number;
  toolCallCounts: Record<string, number>;
  errorCount: number;
  errorsByCategory: Record<string, number>;
  retryAttemptCount: number;
  retryExhausted: boolean;
  durationMs: number | null;
  cancelled: boolean;
  cancelledReason: "external" | "timeout" | null;
  exitCode: number | null;
  subagentCount?: number;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  totalCostUsd?: number;
}

export type ReplayObserver = (event: RunEvent, index: number) => void;

// ── Known event types (synced with @helm/core RunEvent) ───────────────────

const KNOWN_EVENT_TYPES = new Set([
  "run:start",
  "run:end",
  "turn:start",
  "turn:end",
  "assistant:text",
  "tool:call",
  "tool:result",
  "error",
  "run:cancelled",
  "retry",
  "permission:allowed",
  "permission:denied",
  "compaction",
  "subagent:spawn",
  "subagent:complete",
  "mcp:connect",
  "mcp:disconnect",
  "plugin:load",
  "plugin:error",
  "skill:call",
  "skill:error",
  "hook:execute",
  "hook:deny",
  "hook:error",
  "memory:load",
  "memory:write",
  "memory:clear",
  "checkpoint:create",
  "checkpoint:restore",
  "checkpoint:summarize",
  "checkpoint:clean",
  "usage:record",
]);

// ── JournalReader ─────────────────────────────────────────────────────────

function isRunEvent(obj: unknown): obj is RunEvent {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return false;
  const o = obj as Record<string, unknown>;
  return (
    typeof o.type === "string" &&
    o.type.length > 0 &&
    typeof o.timestamp === "number" &&
    Number.isFinite(o.timestamp)
  );
}

export function readJournal(filePath: string): ReadResult {
  const warnings: ReadWarning[] = [];
  let raw: string;

  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch {
    throw new ReadError(`Cannot read journal file: ${filePath}`, filePath);
  }

  if (raw.length === 0) {
    return { events: [], warnings: [] };
  }

  const lines = raw.split(/\r?\n/);
  const events: RunEvent[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      warnings.push({
        line: i + 1,
        message: `Malformed JSON on line ${i + 1}`,
      });
      continue;
    }

    if (!isRunEvent(parsed)) {
      warnings.push({
        line: i + 1,
        message: `Line ${i + 1}: missing required fields "type" and/or "timestamp"`,
      });
      continue;
    }

    const event = parsed as RunEvent;
    if (!KNOWN_EVENT_TYPES.has(event.type)) {
      warnings.push({
        line: i + 1,
        message: `Unknown event type "${event.type}" on line ${i + 1}`,
      });
    }

    events.push(event);
  }

  return { events, warnings };
}

// ── Replay ────────────────────────────────────────────────────────────────

export function replayEvents(
  events: RunEvent[],
  observer?: ReplayObserver,
): void {
  events.forEach((event, index) => {
    observer?.(event, index);
  });
}

// ── Stats ─────────────────────────────────────────────────────────────────

export function computeStats(events: RunEvent[]): RunSummary {
  const eventCounts: Record<string, number> = {};
  const toolCallCounts: Record<string, number> = {};
  const errorsByCategory: Record<string, number> = {};
  const subagentRunIds = new Set<string>();
  let turnCount = 0;
  let errorCount = 0;
  let retryAttemptCount = 0;
  let retryExhausted = false;
  let cancelled = false;
  let cancelledReason: "external" | "timeout" | null = null;
  let exitCode: number | null = null;
  let rootRunId: string | null = null;
  let startTimestamp: number | null = null;
  let endTimestamp: number | null = null;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  let hasUsage = false;

  for (const event of events) {
    eventCounts[event.type] = (eventCounts[event.type] ?? 0) + 1;

    switch (event.type) {
      case "subagent:spawn":
        subagentRunIds.add(event.childRunId);
        break;

      case "run:start":
        if (event.parentRunId) {
          subagentRunIds.add(event.runId);
        } else if (rootRunId === null) {
          rootRunId = event.runId;
          startTimestamp = event.timestamp;
        }
        break;

      case "run:end":
        if (rootRunId !== null && event.runId === rootRunId) {
          endTimestamp = event.timestamp;
          exitCode = event.exitCode;
        } else if (rootRunId === null && !subagentRunIds.has(event.runId)) {
          endTimestamp = event.timestamp;
          exitCode = event.exitCode;
        }
        break;

      case "turn:start":
        turnCount++;
        break;

      case "tool:call":
        toolCallCounts[event.toolName] =
          (toolCallCounts[event.toolName] ?? 0) + 1;
        break;

      case "error":
        errorCount++;
        if (event.errorCategory) {
          errorsByCategory[event.errorCategory] =
            (errorsByCategory[event.errorCategory] ?? 0) + 1;
        }
        break;

      case "retry":
        if (event.phase === "attempt") {
          retryAttemptCount++;
        } else if (event.phase === "exhausted") {
          retryExhausted = true;
        }
        break;

      case "run:cancelled":
        if (rootRunId === null || event.runId === rootRunId) {
          cancelled = true;
          cancelledReason = event.reason;
        }
        break;

      case "usage:record":
        hasUsage = true;
        totalInputTokens += event.inputTokens;
        totalOutputTokens += event.outputTokens;
        if (event.costUsd !== undefined) {
          totalCostUsd += event.costUsd;
        }
        break;
    }
  }

  const durationMs =
    startTimestamp !== null && endTimestamp !== null && endTimestamp >= startTimestamp
      ? endTimestamp - startTimestamp
      : null;

  return {
    eventCounts,
    turnCount,
    toolCallCounts,
    errorCount,
    errorsByCategory,
    retryAttemptCount,
    retryExhausted,
    durationMs,
    cancelled,
    cancelledReason,
    exitCode,
    ...(subagentRunIds.size > 0 ? { subagentCount: subagentRunIds.size } : {}),
    ...(hasUsage ? { totalInputTokens, totalOutputTokens, totalCostUsd } : {}),
  };
}

// ── Filtering & Timeline ──────────────────────────────────────────────────

export interface FilterEventsOptions {
  types?: string[];
  runId?: string;
  since?: number;
  until?: number;
}

export function filterEvents(events: RunEvent[], opts: FilterEventsOptions): RunEvent[] {
  const typeSet = opts.types && opts.types.length > 0 ? new Set(opts.types) : null;
  return events.filter((ev) => {
    if (typeSet && !typeSet.has(ev.type)) return false;
    if (opts.runId !== undefined) {
      const evRunId = "runId" in ev ? ev.runId : undefined;
      if (evRunId !== opts.runId) return false;
    }
    if (opts.since !== undefined && ev.timestamp < opts.since) return false;
    if (opts.until !== undefined && ev.timestamp > opts.until) return false;
    return true;
  });
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function truncateInline(s: string, max = 72): string {
  const single = s.replace(/\s+/g, " ").trim();
  return single.length > max ? single.slice(0, max - 1) + "…" : single;
}

/** Render a chronological execution tree with subagent nesting, tool timing, and summary footer. */
export function formatTimeline(events: RunEvent[]): string {
  if (events.length === 0) return "No events.";

  const depthByRun = new Map<string, number>();
  const parentByRun = new Map<string, string>();
  const toolStartTs = new Map<string, number>();
  const lines: string[] = [];
  const baseTs = events[0]!.timestamp;

  const getDepth = (runId?: string): number => {
    if (!runId) return 0;
    const cached = depthByRun.get(runId);
    if (cached !== undefined) return cached;
    let depth = 0;
    let cur = runId;
    const seen = new Set<string>();
    while (parentByRun.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = parentByRun.get(cur)!;
      depth++;
    }
    depthByRun.set(runId, depth);
    return depth;
  };

  for (const ev of events) {
    if (ev.type === "subagent:spawn") {
      parentByRun.set(ev.childRunId, ev.runId);
      depthByRun.delete(ev.childRunId);
    } else if (ev.type === "run:start" && ev.parentRunId) {
      parentByRun.set(ev.runId, ev.parentRunId);
      depthByRun.delete(ev.runId);
    }

    const evRunId = "runId" in ev ? ev.runId : undefined;
    const indent = "  ".repeat(getDepth(evRunId));
    const rel = `+${formatMs(Math.max(0, ev.timestamp - baseTs))}`.padStart(8);

    switch (ev.type) {
      case "run:start":
        lines.push(`${rel} ${indent}▶ run:start ${ev.runId}${ev.parentRunId ? ` (parent=${ev.parentRunId})` : ""}`);
        break;
      case "run:end":
        lines.push(`${rel} ${indent}■ run:end ${ev.runId} exit=${ev.exitCode}`);
        break;
      case "run:cancelled":
        lines.push(`${rel} ${indent}⏹ run:cancelled reason=${ev.reason}`);
        break;
      case "turn:start":
        lines.push(`${rel} ${indent}── turn ${ev.turnIndex} ──`);
        break;
      case "tool:call": {
        const key = `${ev.runId}:${ev.toolCallId ?? ev.toolName}`;
        toolStartTs.set(key, ev.timestamp);
        const args = truncateInline(JSON.stringify(ev.args), 56);
        lines.push(`${rel} ${indent}  ⚙ ${ev.toolName}(${args})`);
        break;
      }
      case "tool:result": {
        const key = `${ev.runId}:${ev.toolCallId ?? ev.toolName}`;
        const start = toolStartTs.get(key);
        const dur = start !== undefined ? ` [${formatMs(Math.max(0, ev.timestamp - start))}]` : "";
        if (start !== undefined) toolStartTs.delete(key);
        const isErr = ev.output.startsWith("Error:");
        const icon = isErr ? "✗" : "✓";
        lines.push(`${rel} ${indent}    ${icon} ${ev.toolName}${dur}: ${truncateInline(ev.output, 64)}`);
        break;
      }
      case "assistant:text":
        lines.push(`${rel} ${indent}  ● ${truncateInline(ev.content, 72)}`);
        break;
      case "retry":
        lines.push(`${rel} ${indent}  ↻ retry ${ev.phase} (${ev.attemptNumber}/${ev.maxAttempts}) ${truncateInline(ev.errorMessage, 48)}`);
        break;
      case "compaction":
        lines.push(`${rel} ${indent}  🗜 compaction (${ev.strategy}) msgs ${ev.messageCountBefore}→${ev.messageCountAfter}`);
        break;
      case "checkpoint:create":
        lines.push(`${rel} ${indent}  📸 checkpoint ${ev.checkpointId} (${ev.checkpointType})`);
        break;
      case "checkpoint:restore":
        lines.push(`${rel} ${indent}  ⏪ restore ${ev.checkpointId} (${ev.action})`);
        break;
      case "checkpoint:summarize":
        lines.push(`${rel} ${indent}  📝 summarize ${ev.checkpointId} (${ev.direction}) ${ev.messageCountBefore}→${ev.messageCountAfter}`);
        break;
      case "subagent:spawn":
        lines.push(`${rel} ${indent}  🤖 spawn subagent ${ev.childRunId}`);
        break;
      case "subagent:complete":
        lines.push(`${rel} ${indent}  🏁 subagent ${ev.runId} done exit=${ev.exitCode}`);
        break;
      case "permission:denied":
        lines.push(`${rel} ${indent}  ⊘ perm denied ${ev.toolName}: ${ev.reason}`);
        break;
      case "error":
        lines.push(`${rel} ${indent}  ✗ error (${ev.errorCategory ?? ev.errorType}): ${truncateInline(ev.message, 64)}`);
        break;
      case "usage:record":
        lines.push(
          `${rel} ${indent}  $ usage in=${ev.inputTokens} out=${ev.outputTokens}` +
            (ev.costUsd !== undefined ? ` $${ev.costUsd.toFixed(6)}` : ""),
        );
        break;
      default:
        break;
    }
  }

  const stats = computeStats(events);
  const summaryParts = [
    `${events.length} events`,
    `${stats.turnCount} turn(s)`,
    `${Object.values(stats.toolCallCounts).reduce((a, b) => a + b, 0)} tool call(s)`,
  ];
  if (stats.errorCount > 0) summaryParts.push(`${stats.errorCount} error(s)`);
  if (stats.durationMs !== null) summaryParts.push(`duration ${formatMs(stats.durationMs)}`);
  if (stats.totalInputTokens !== undefined || stats.totalOutputTokens !== undefined) {
    summaryParts.push(`tokens ${stats.totalInputTokens ?? 0}/${stats.totalOutputTokens ?? 0}`);
  }
  if (stats.totalCostUsd !== undefined) {
    summaryParts.push(`cost $${stats.totalCostUsd.toFixed(6)}`);
  }
  lines.push(`Summary: ${summaryParts.join(" · ")}`);

  return lines.join("\n");
}

// ── ReadError ─────────────────────────────────────────────────────────────

export class ReadError extends Error {
  readonly filePath: string;

  constructor(message: string, filePath: string) {
    super(message);
    this.name = "ReadError";
    this.filePath = filePath;
  }
}
