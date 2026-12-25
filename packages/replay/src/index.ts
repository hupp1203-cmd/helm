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
  totalCachedTokens?: number;
  totalReasoningTokens?: number;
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

// ── Usage deduplication & cost normalization ──────────────────────────────

type UsageRecordEvent = Extract<RunEvent, { type: "usage:record" }>;

/**
 * Maximum timestamp delta (ms) within which two matching `usage:record` events
 * for the same turn (e.g. AgentLoop `X-t1` + legacy REPL `X`) are considered duplicates.
 */
const USAGE_DEDUP_WINDOW_MS = 5_000;

interface CanonicalUsageRecord {
  primaryIndex: number;
  runId: string;
  costScope: string;
  turnIndex: number;
  provider?: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  /** Raw costUsd recorded on the event (may be cumulative for legacy pairs). */
  rawCostUsd?: number;
  /** Normalized per-turn incremental costUsd for display and aggregation. */
  displayCostUsd?: number;
  timestamp: number;
  /** True when merged from a legacy duplicate pair (one without costUsd, one with costUsd). */
  isLegacyCostPair: boolean;
  /** True once a second duplicate partner has already been merged into this record. */
  paired: boolean;
}

interface UsageAnalysis {
  canonicalByIndex: Map<number, CanonicalUsageRecord>;
  suppressedIndices: Set<number>;
  hasUsage: boolean;
  totalInputTokens: number;
  totalOutputTokens: number;
  hasCachedTokens: boolean;
  totalCachedTokens: number;
  hasReasoningTokens: boolean;
  totalReasoningTokens: number;
  totalCostUsd: number;
}

function stripTurnRunSuffix(runId: string): string | null {
  const match = /^(.*)-t\d+$/.exec(runId);
  return match ? match[1]! : null;
}

/**
 * Returns the parent scope runId if `runIdA` and `runIdB` refer to the same turn
 * (equal runIds, or one is a `-tN` child of the other); otherwise null.
 * Two distinct children (`X-t1` and `X-t2`) are NOT considered related.
 */
function matchUsageRunIdScope(runIdA: string, runIdB: string): string | null {
  if (runIdA === runIdB) return runIdA;
  if (stripTurnRunSuffix(runIdA) === runIdB) return runIdB;
  if (stripTurnRunSuffix(runIdB) === runIdA) return runIdA;
  return null;
}

function isDuplicateUsagePair(
  existing: CanonicalUsageRecord,
  candidate: UsageRecordEvent,
): string | null {
  if (existing.paired) return null;
  if (existing.turnIndex !== candidate.turnIndex) return null;
  if (existing.inputTokens !== candidate.inputTokens) return null;
  if (existing.outputTokens !== candidate.outputTokens) return null;
  if (
    existing.cachedTokens !== undefined &&
    candidate.cachedTokens !== undefined &&
    existing.cachedTokens !== candidate.cachedTokens
  ) {
    return null;
  }
  if (
    existing.reasoningTokens !== undefined &&
    candidate.reasoningTokens !== undefined &&
    existing.reasoningTokens !== candidate.reasoningTokens
  ) {
    return null;
  }
  if (Math.abs(candidate.timestamp - existing.timestamp) > USAGE_DEDUP_WINDOW_MS) {
    return null;
  }
  return matchUsageRunIdScope(existing.runId, candidate.runId);
}

function roundTotalCost(value: number): number {
  return Math.round(value * 1_000_000_000_000) / 1_000_000_000_000;
}

/**
 * Deduplicate legacy duplicated `usage:record` events and normalize costs.
 *
 * Legacy REPL sessions emitted two `usage:record` events per turn:
 *   1. `AgentLoop` logged `{ runId: "X-t1", turnIndex, inputTokens, outputTokens }` without `costUsd`
 *   2. REPL logged `{ runId: "X", turnIndex, inputTokens, outputTokens, costUsd: cumulative }`
 *
 * Behavior:
 * - Clean single-record journals: every `usage:record` is kept as-is and `costUsd` values
 *   are summed directly as incremental per-turn costs.
 * - Legacy duplicate pairs: the two records are merged into one canonical record so input,
 *   output, cached, and reasoning tokens are never double-counted. For legacy pairs within
 *   the same parent `runId` scope where `costUsd` is monotonically non-decreasing across
 *   2+ turns, the series is treated as cumulative (total = final snapshot; each turn's
 *   `displayCostUsd` is the delta from the previous snapshot), eliminating N-fold inflation.
 *   If a legacy-paired series is non-monotonic, costs are summed as incremental.
 */
function analyzeUsageEvents(events: RunEvent[]): UsageAnalysis {
  const records: CanonicalUsageRecord[] = [];
  const suppressedIndices = new Set<number>();

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.type !== "usage:record") continue;

    // Search backwards for an unpaired matching record within the timestamp window
    let matched: CanonicalUsageRecord | null = null;
    let matchedScope: string | null = null;
    for (let j = records.length - 1; j >= 0; j--) {
      const prev = records[j]!;
      if (Math.abs(ev.timestamp - prev.timestamp) > USAGE_DEDUP_WINDOW_MS) {
        if (ev.timestamp - prev.timestamp > USAGE_DEDUP_WINDOW_MS) break;
        continue;
      }
      const scope = isDuplicateUsagePair(prev, ev);
      if (scope !== null) {
        matched = prev;
        matchedScope = scope;
        break;
      }
    }

    if (matched && matchedScope !== null) {
      const hadCost = matched.rawCostUsd !== undefined;
      const hasCost = ev.costUsd !== undefined;
      matched.paired = true;
      matched.costScope = matchedScope;
      if (hadCost !== hasCost) {
        matched.isLegacyCostPair = true;
      }
      if (!hadCost && hasCost) {
        matched.rawCostUsd = ev.costUsd;
      }
      if (matched.provider === undefined && ev.provider !== undefined) {
        matched.provider = ev.provider;
      }
      if (matched.model === undefined && ev.model !== undefined) {
        matched.model = ev.model;
      }
      if (matched.cachedTokens === undefined && ev.cachedTokens !== undefined) {
        matched.cachedTokens = ev.cachedTokens;
      }
      if (matched.reasoningTokens === undefined && ev.reasoningTokens !== undefined) {
        matched.reasoningTokens = ev.reasoningTokens;
      }
      suppressedIndices.add(i);
      continue;
    }

    records.push({
      primaryIndex: i,
      runId: ev.runId,
      costScope: ev.runId,
      turnIndex: ev.turnIndex,
      provider: ev.provider,
      model: ev.model,
      inputTokens: ev.inputTokens,
      outputTokens: ev.outputTokens,
      cachedTokens: ev.cachedTokens,
      reasoningTokens: ev.reasoningTokens,
      rawCostUsd: ev.costUsd,
      displayCostUsd: ev.costUsd,
      timestamp: ev.timestamp,
      isLegacyCostPair: false,
      paired: false,
    });
  }

  // Group legacy cost-paired records by parent scope to detect cumulative cost series
  const legacyByScope = new Map<string, CanonicalUsageRecord[]>();
  for (const rec of records) {
    if (rec.isLegacyCostPair && rec.rawCostUsd !== undefined) {
      let list = legacyByScope.get(rec.costScope);
      if (!list) {
        list = [];
        legacyByScope.set(rec.costScope, list);
      }
      list.push(rec);
    }
  }

  let totalCostUsd = 0;

  // Handle legacy paired scopes
  const handledAsLegacy = new Set<CanonicalUsageRecord>();
  for (const list of legacyByScope.values()) {
    for (const r of list) handledAsLegacy.add(r);

    let monotonic = list.length >= 2;
    for (let i = 1; i < list.length; i++) {
      if (list[i]!.rawCostUsd! < list[i - 1]!.rawCostUsd!) {
        monotonic = false;
        break;
      }
    }

    if (monotonic) {
      // Cumulative series: total cost is the final snapshot; per-turn display cost is delta
      let prevCost = 0;
      for (const r of list) {
        const cur = r.rawCostUsd!;
        r.displayCostUsd = roundTotalCost(Math.max(0, cur - prevCost));
        prevCost = cur;
      }
      totalCostUsd += list[list.length - 1]!.rawCostUsd!;
    } else {
      // Single record or non-monotonic (incremental) series: sum directly
      for (const r of list) {
        r.displayCostUsd = r.rawCostUsd;
        totalCostUsd += r.rawCostUsd!;
      }
    }
  }

  // Sum tokens across all canonical records and sum non-legacy incremental costs
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  let totalReasoningTokens = 0;
  let hasCachedTokens = false;
  let hasReasoningTokens = false;
  const canonicalByIndex = new Map<number, CanonicalUsageRecord>();

  for (const rec of records) {
    canonicalByIndex.set(rec.primaryIndex, rec);
    totalInputTokens += rec.inputTokens;
    totalOutputTokens += rec.outputTokens;
    if (rec.cachedTokens !== undefined) {
      hasCachedTokens = true;
      totalCachedTokens += rec.cachedTokens;
    }
    if (rec.reasoningTokens !== undefined) {
      hasReasoningTokens = true;
      totalReasoningTokens += rec.reasoningTokens;
    }
    if (!handledAsLegacy.has(rec) && rec.rawCostUsd !== undefined) {
      rec.displayCostUsd = rec.rawCostUsd;
      totalCostUsd += rec.rawCostUsd;
    }
  }

  return {
    canonicalByIndex,
    suppressedIndices,
    hasUsage: records.length > 0,
    totalInputTokens,
    totalOutputTokens,
    hasCachedTokens,
    totalCachedTokens,
    hasReasoningTokens,
    totalReasoningTokens,
    totalCostUsd: roundTotalCost(totalCostUsd),
  };
}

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
        // Handled by analyzeUsageEvents below (deduplicates legacy pairs)
        break;
    }
  }

  const usage = analyzeUsageEvents(events);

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
    ...(usage.hasUsage
      ? {
          totalInputTokens: usage.totalInputTokens,
          totalOutputTokens: usage.totalOutputTokens,
          ...(usage.hasCachedTokens ? { totalCachedTokens: usage.totalCachedTokens } : {}),
          ...(usage.hasReasoningTokens ? { totalReasoningTokens: usage.totalReasoningTokens } : {}),
          totalCostUsd: usage.totalCostUsd,
        }
      : {}),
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

function formatUsageLineParts(rec: CanonicalUsageRecord): string {
  const inPart =
    rec.cachedTokens !== undefined && rec.cachedTokens > 0
      ? `in=${rec.inputTokens} (cached=${rec.cachedTokens})`
      : `in=${rec.inputTokens}`;
  const outPart =
    rec.reasoningTokens !== undefined && rec.reasoningTokens > 0
      ? `out=${rec.outputTokens} (reason=${rec.reasoningTokens})`
      : `out=${rec.outputTokens}`;
  const costPart = rec.displayCostUsd !== undefined ? ` $${rec.displayCostUsd.toFixed(6)}` : "";
  return `$ usage ${inPart} ${outPart}${costPart}`;
}

/** Render a chronological execution tree with subagent nesting, tool timing, and summary footer. */
export function formatTimeline(events: RunEvent[]): string {
  if (events.length === 0) return "No events.";

  const usageAnalysis = analyzeUsageEvents(events);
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

  for (let idx = 0; idx < events.length; idx++) {
    const ev = events[idx]!;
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
        lines.push(`${rel} ${indent}■ run:end ${ev.runId} exit=${ev.exitCode}${ev.truncated ? " (truncated)" : ""}`);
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
      case "usage:record": {
        if (usageAnalysis.suppressedIndices.has(idx)) break;
        const canonical = usageAnalysis.canonicalByIndex.get(idx);
        if (canonical) {
          lines.push(`${rel} ${indent}  ${formatUsageLineParts(canonical)}`);
        }
        break;
      }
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
    const tokenDetails: string[] = [];
    if (stats.totalCachedTokens !== undefined && stats.totalCachedTokens > 0) {
      tokenDetails.push(`cached ${stats.totalCachedTokens}`);
    }
    if (stats.totalReasoningTokens !== undefined && stats.totalReasoningTokens > 0) {
      tokenDetails.push(`reason ${stats.totalReasoningTokens}`);
    }
    const detailSuffix = tokenDetails.length > 0 ? ` (${tokenDetails.join(", ")})` : "";
    summaryParts.push(`tokens ${stats.totalInputTokens ?? 0}/${stats.totalOutputTokens ?? 0}${detailSuffix}`);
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
