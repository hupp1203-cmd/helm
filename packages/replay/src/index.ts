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

export interface SubagentRunStats {
  runId: string;
  parentRunId: string | null;
  task?: string;
  exitCode: number | null;
  turns: number;
  durationMs: number | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  timedOut: boolean;
  budgetExceeded: boolean;
}

export interface SubagentSummaryStats {
  count: number;
  completedCount: number;
  failedCount: number;
  timedOutCount: number;
  budgetExceededCount: number;
  totalTurns: number;
  totalDurationMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  runs: SubagentRunStats[];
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
  subagentStats?: SubagentSummaryStats;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  totalCachedTokens?: number;
  totalReasoningTokens?: number;
  totalCostUsd?: number;
}

/** Alias for `RunSummary`. */
export type ReplayStats = RunSummary;

export interface ToolLatencyStats {
  count: number;
  errorCount: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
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

function computeSubagentStats(
  events: RunEvent[],
  usage: UsageAnalysis,
): SubagentSummaryStats | undefined {
  interface SubAcc {
    runId: string;
    parentRunId: string | null;
    task?: string;
    spawnTs: number | null;
    startTs: number | null;
    endTs: number | null;
    completeTs: number | null;
    runEndExitCode: number | null;
    turnsFromEvents: number;
    completeEvent?: Extract<RunEvent, { type: "subagent:complete" }>;
  }

  const accById = new Map<string, SubAcc>();
  const ensureAcc = (runId: string): SubAcc => {
    let acc = accById.get(runId);
    if (!acc) {
      acc = {
        runId,
        parentRunId: null,
        spawnTs: null,
        startTs: null,
        endTs: null,
        completeTs: null,
        runEndExitCode: null,
        turnsFromEvents: 0,
      };
      accById.set(runId, acc);
    }
    return acc;
  };

  // Pass 1: discover all subagent runIds and spawn/complete metadata
  for (const ev of events) {
    if (ev.type === "subagent:spawn") {
      const acc = ensureAcc(ev.childRunId);
      if (acc.parentRunId === null) acc.parentRunId = ev.runId;
      if (acc.task === undefined && ev.task) acc.task = ev.task;
      if (acc.spawnTs === null) acc.spawnTs = ev.timestamp;
    } else if (ev.type === "run:start" && ev.parentRunId) {
      const acc = ensureAcc(ev.runId);
      if (acc.parentRunId === null) acc.parentRunId = ev.parentRunId;
      if (acc.startTs === null) acc.startTs = ev.timestamp;
    } else if (ev.type === "subagent:complete") {
      const acc = ensureAcc(ev.runId);
      if (acc.parentRunId === null && ev.parentRunId) acc.parentRunId = ev.parentRunId;
      acc.completeEvent = ev;
      acc.completeTs = ev.timestamp;
    }
  }

  if (accById.size === 0) return undefined;

  // Pass 2: collect direct turns and run:end timestamps for discovered subagents
  for (const ev of events) {
    if (ev.type === "turn:start" && accById.has(ev.runId)) {
      accById.get(ev.runId)!.turnsFromEvents += 1;
    } else if (ev.type === "run:end" && accById.has(ev.runId)) {
      const acc = accById.get(ev.runId)!;
      acc.endTs = ev.timestamp;
      acc.runEndExitCode = ev.exitCode;
    }
  }

  // Pass 3: collect canonical (deduped) per-subagent usage from usage:record events
  const usageBySub = new Map<
    string,
    { inputTokens: number; outputTokens: number; costUsd: number }
  >();
  for (const rec of usage.canonicalByIndex.values()) {
    if (!accById.has(rec.runId)) continue;
    let u = usageBySub.get(rec.runId);
    if (!u) {
      u = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
      usageBySub.set(rec.runId, u);
    }
    u.inputTokens += rec.inputTokens;
    u.outputTokens += rec.outputTokens;
    if (rec.displayCostUsd !== undefined && Number.isFinite(rec.displayCostUsd)) {
      u.costUsd += rec.displayCostUsd;
    }
  }

  const runs: SubagentRunStats[] = [];
  let completedCount = 0;
  let failedCount = 0;
  let timedOutCount = 0;
  let budgetExceededCount = 0;
  let totalTurns = 0;
  let totalDurationMs = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;

  for (const acc of accById.values()) {
    const ce = acc.completeEvent;
    const childUsage = usageBySub.get(acc.runId);

    const exitCode = ce ? ce.exitCode : acc.runEndExitCode;
    const turns =
      ce?.turns !== undefined && Number.isFinite(ce.turns)
        ? ce.turns
        : acc.turnsFromEvents;

    let durationMs: number | null = null;
    if (ce?.durationMs !== undefined && Number.isFinite(ce.durationMs) && ce.durationMs >= 0) {
      durationMs = ce.durationMs;
    } else {
      const t0 = acc.startTs ?? acc.spawnTs;
      const t1 = acc.endTs ?? acc.completeTs;
      if (t0 !== null && t1 !== null && t1 >= t0) {
        durationMs = t1 - t0;
      }
    }

    const inputTokens =
      ce?.inputTokens !== undefined && Number.isFinite(ce.inputTokens)
        ? ce.inputTokens
        : childUsage?.inputTokens ?? 0;
    const outputTokens =
      ce?.outputTokens !== undefined && Number.isFinite(ce.outputTokens)
        ? ce.outputTokens
        : childUsage?.outputTokens ?? 0;
    const completeCost =
      ce?.costUsd !== undefined && Number.isFinite(ce.costUsd) ? ce.costUsd : undefined;
    const derivedCost = childUsage?.costUsd ?? 0;
    const costUsd = roundTotalCost(
      completeCost !== undefined && (completeCost > 0 || derivedCost <= 0)
        ? completeCost
        : derivedCost,
    );
    const timedOut = Boolean(ce?.timedOut);
    const budgetExceeded = Boolean(ce?.budgetExceeded);

    if (ce || exitCode !== null) completedCount += 1;
    if (exitCode !== null && exitCode !== 0) failedCount += 1;
    if (timedOut) timedOutCount += 1;
    if (budgetExceeded) budgetExceededCount += 1;

    totalTurns += turns;
    if (durationMs !== null) totalDurationMs += durationMs;
    totalInputTokens += inputTokens;
    totalOutputTokens += outputTokens;
    totalCostUsd += costUsd;

    runs.push({
      runId: acc.runId,
      parentRunId: acc.parentRunId,
      ...(acc.task !== undefined ? { task: acc.task } : {}),
      exitCode,
      turns,
      durationMs,
      inputTokens,
      outputTokens,
      costUsd,
      timedOut,
      budgetExceeded,
    });
  }

  return {
    count: runs.length,
    completedCount,
    failedCount,
    timedOutCount,
    budgetExceededCount,
    totalTurns,
    totalDurationMs,
    totalInputTokens,
    totalOutputTokens,
    totalCostUsd: roundTotalCost(totalCostUsd),
    runs,
  };
}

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

      case "subagent:complete":
        subagentRunIds.add(event.runId);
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
  const subagentStats = computeSubagentStats(events, usage);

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
    ...(subagentStats ? { subagentStats } : {}),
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

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function nearestRankPercentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx]!;
}

/**
 * Compute per-tool call counts, error counts, and latency statistics (avg/p50/p95/max ms)
 * by matching `tool:call` -> `tool:result` pairs on `${runId}:${toolCallId ?? toolName}`.
 */
export function computeToolMetrics(events: RunEvent[]): Record<string, ToolLatencyStats> {
  const accumulators = new Map<
    string,
    { count: number; errorCount: number; latencies: number[] }
  >();
  const pendingStarts = new Map<string, number[]>();

  const getAcc = (toolName: string) => {
    let acc = accumulators.get(toolName);
    if (!acc) {
      acc = { count: 0, errorCount: 0, latencies: [] };
      accumulators.set(toolName, acc);
    }
    return acc;
  };

  for (const ev of events) {
    if (ev.type === "tool:call") {
      const acc = getAcc(ev.toolName);
      acc.count += 1;
      const key = `${ev.runId}:${ev.toolCallId ?? ev.toolName}`;
      let queue = pendingStarts.get(key);
      if (!queue) {
        queue = [];
        pendingStarts.set(key, queue);
      }
      queue.push(ev.timestamp);
    } else if (ev.type === "tool:result") {
      const acc = getAcc(ev.toolName);
      if (typeof ev.output === "string" && ev.output.startsWith("Error:")) {
        acc.errorCount += 1;
      }
      const key = `${ev.runId}:${ev.toolCallId ?? ev.toolName}`;
      const queue = pendingStarts.get(key);
      const startTs = queue?.shift();
      if (queue && queue.length === 0) {
        pendingStarts.delete(key);
      }
      if (startTs !== undefined) {
        acc.latencies.push(Math.max(0, ev.timestamp - startTs));
      } else {
        // Orphan tool:result without a preceding tool:call in the slice
        acc.count += 1;
      }
    }
  }

  const metrics: Record<string, ToolLatencyStats> = {};
  for (const [toolName, acc] of accumulators.entries()) {
    const sorted = [...acc.latencies].sort((a, b) => a - b);
    const n = sorted.length;
    if (n === 0) {
      metrics[toolName] = {
        count: acc.count,
        errorCount: acc.errorCount,
        avgMs: 0,
        p50Ms: 0,
        p95Ms: 0,
        maxMs: 0,
      };
      continue;
    }
    const sum = sorted.reduce((a, b) => a + b, 0);
    metrics[toolName] = {
      count: acc.count,
      errorCount: acc.errorCount,
      avgMs: roundMs(sum / n),
      p50Ms: roundMs(nearestRankPercentile(sorted, 0.5)),
      p95Ms: roundMs(nearestRankPercentile(sorted, 0.95)),
      maxMs: roundMs(sorted[n - 1]!),
    };
  }

  return metrics;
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

type TimelineKind =
  | "lifecycle"
  | "turn"
  | "tool-call"
  | "tool-ok"
  | "tool-error"
  | "assistant"
  | "retry"
  | "compaction"
  | "checkpoint"
  | "subagent"
  | "error"
  | "usage";

export interface TimelineFilterOptions {
  /** Retain matching tool:call/tool:result events plus structural run/subagent frames. */
  toolName?: string;
  /** Retain errors, retries, permission denials, failed tool results, and failed run/subagent completions plus structural run frames. */
  errorsOnly?: boolean;
  /** Retain events belonging to this runId (or subagent:spawn whose childRunId matches). */
  runId?: string;
}

interface TimelineEntry {
  rel: string;
  indent: string;
  text: string;
  kind: TimelineKind;
}

function matchesTimelineRunId(ev: RunEvent, runId: string): boolean {
  if ("runId" in ev && ev.runId === runId) return true;
  if (ev.type === "subagent:spawn" && ev.childRunId === runId) return true;
  return false;
}

function matchesTimelineFilter(ev: RunEvent, options?: TimelineFilterOptions): boolean {
  if (!options) return true;
  const { toolName, errorsOnly, runId } = options;

  if (runId !== undefined && !matchesTimelineRunId(ev, runId)) {
    return false;
  }

  if (errorsOnly) {
    if (ev.type === "run:start" || ev.type === "run:end" || ev.type === "run:cancelled") {
      return true;
    }
    if (ev.type === "error" || ev.type === "retry") {
      return true;
    }
    if (ev.type === "permission:denied") {
      return toolName === undefined || ev.toolName === toolName;
    }
    if (ev.type === "tool:result") {
      const outputStr = typeof ev.output === "string" ? ev.output : String(ev.output ?? "");
      if (!outputStr.startsWith("Error:")) return false;
      return toolName === undefined || ev.toolName === toolName;
    }
    if (ev.type === "subagent:complete") {
      return ev.exitCode !== 0 || Boolean(ev.timedOut) || Boolean(ev.budgetExceeded);
    }
    return false;
  }

  if (toolName !== undefined) {
    if (
      ev.type === "run:start" ||
      ev.type === "run:end" ||
      ev.type === "subagent:spawn" ||
      ev.type === "subagent:complete"
    ) {
      return true;
    }
    if (ev.type === "tool:call" || ev.type === "tool:result") {
      return ev.toolName === toolName;
    }
    return false;
  }

  return true;
}

function buildTimelineEntries(
  events: RunEvent[],
  options?: TimelineFilterOptions,
): TimelineEntry[] {
  if (events.length === 0) return [];

  const usageAnalysis = analyzeUsageEvents(events);
  const depthByRun = new Map<string, number>();
  const parentByRun = new Map<string, string>();
  const toolStartTs = new Map<string, number>();
  const entries: TimelineEntry[] = [];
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

    // Track tool start timestamps even when tool:call itself is filtered out
    // (e.g. errorsOnly: true) so failed tool:result still reports accurate duration.
    if (ev.type === "tool:call") {
      const key = `${ev.runId}:${ev.toolCallId ?? ev.toolName}`;
      toolStartTs.set(key, ev.timestamp);
    }

    if (!matchesTimelineFilter(ev, options)) {
      if (ev.type === "tool:result") {
        const key = `${ev.runId}:${ev.toolCallId ?? ev.toolName}`;
        toolStartTs.delete(key);
      }
      continue;
    }

    const evRunId = "runId" in ev ? ev.runId : undefined;
    const indent = "  ".repeat(getDepth(evRunId));
    const rel = `+${formatMs(Math.max(0, ev.timestamp - baseTs))}`.padStart(8);

    switch (ev.type) {
      case "run:start":
        entries.push({
          rel,
          indent,
          kind: "lifecycle",
          text: `▶ run:start ${ev.runId}${ev.parentRunId ? ` (parent=${ev.parentRunId})` : ""}`,
        });
        break;
      case "run:end":
        entries.push({
          rel,
          indent,
          kind: "lifecycle",
          text: `■ run:end ${ev.runId} exit=${ev.exitCode}${ev.truncated ? " (truncated)" : ""}`,
        });
        break;
      case "run:cancelled":
        entries.push({
          rel,
          indent,
          kind: "error",
          text: `⏹ run:cancelled reason=${ev.reason}`,
        });
        break;
      case "turn:start":
        entries.push({
          rel,
          indent,
          kind: "turn",
          text: `── turn ${ev.turnIndex} ──`,
        });
        break;
      case "tool:call": {
        const args = truncateInline(JSON.stringify(ev.args ?? {}), 56);
        entries.push({
          rel,
          indent,
          kind: "tool-call",
          text: `  ⚙ ${ev.toolName}(${args})`,
        });
        break;
      }
      case "tool:result": {
        const key = `${ev.runId}:${ev.toolCallId ?? ev.toolName}`;
        const start = toolStartTs.get(key);
        const dur = start !== undefined ? ` [${formatMs(Math.max(0, ev.timestamp - start))}]` : "";
        if (start !== undefined) toolStartTs.delete(key);
        const outputStr = typeof ev.output === "string" ? ev.output : String(ev.output ?? "");
        const isErr = outputStr.startsWith("Error:");
        const icon = isErr ? "✗" : "✓";
        entries.push({
          rel,
          indent,
          kind: isErr ? "tool-error" : "tool-ok",
          text: `    ${icon} ${ev.toolName}${dur}: ${truncateInline(outputStr, 64)}`,
        });
        break;
      }
      case "assistant:text":
        entries.push({
          rel,
          indent,
          kind: "assistant",
          text: `  ● ${truncateInline(ev.content ?? "", 72)}`,
        });
        break;
      case "retry":
        entries.push({
          rel,
          indent,
          kind: "retry",
          text: `  ↻ retry ${ev.phase} (${ev.attemptNumber}/${ev.maxAttempts}) ${truncateInline(ev.errorMessage ?? "", 48)}`,
        });
        break;
      case "compaction":
        entries.push({
          rel,
          indent,
          kind: "compaction",
          text: `  🗜 compaction (${ev.strategy}) msgs ${ev.messageCountBefore}→${ev.messageCountAfter}`,
        });
        break;
      case "checkpoint:create":
        entries.push({
          rel,
          indent,
          kind: "checkpoint",
          text: `  📸 checkpoint ${ev.checkpointId} (${ev.checkpointType})`,
        });
        break;
      case "checkpoint:restore":
        entries.push({
          rel,
          indent,
          kind: "checkpoint",
          text: `  ⏪ restore ${ev.checkpointId} (${ev.action})`,
        });
        break;
      case "checkpoint:summarize":
        entries.push({
          rel,
          indent,
          kind: "checkpoint",
          text: `  📝 summarize ${ev.checkpointId} (${ev.direction}) ${ev.messageCountBefore}→${ev.messageCountAfter}`,
        });
        break;
      case "subagent:spawn":
        entries.push({
          rel,
          indent,
          kind: "subagent",
          text: `  🤖 spawn subagent ${ev.childRunId}`,
        });
        break;
      case "subagent:complete": {
        const details: string[] = [];
        if (ev.turns !== undefined && Number.isFinite(ev.turns)) {
          details.push(`${ev.turns} ${ev.turns === 1 ? "turn" : "turns"}`);
        }
        if (ev.durationMs !== undefined && Number.isFinite(ev.durationMs)) {
          details.push(formatMs(ev.durationMs));
        }
        if (ev.costUsd !== undefined && Number.isFinite(ev.costUsd)) {
          details.push(`$${ev.costUsd.toFixed(6)}`);
        }
        if (ev.timedOut) details.push("timed out");
        if (ev.budgetExceeded) details.push("budget exceeded");
        const suffix = details.length > 0 ? ` (${details.join(" · ")})` : "";
        entries.push({
          rel,
          indent,
          kind: "subagent",
          text: `  🏁 subagent ${ev.runId} done exit=${ev.exitCode}${suffix}`,
        });
        break;
      }
      case "permission:denied":
        entries.push({
          rel,
          indent,
          kind: "error",
          text: `  ⊘ perm denied ${ev.toolName}: ${ev.reason ?? ""}`,
        });
        break;
      case "error":
        entries.push({
          rel,
          indent,
          kind: "error",
          text: `  ✗ error (${ev.errorCategory ?? ev.errorType}): ${truncateInline(ev.message ?? "", 64)}`,
        });
        break;
      case "usage:record": {
        if (usageAnalysis.suppressedIndices.has(idx)) break;
        const canonical = usageAnalysis.canonicalByIndex.get(idx);
        if (canonical) {
          entries.push({
            rel,
            indent,
            kind: "usage",
            text: `  ${formatUsageLineParts(canonical)}`,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  return entries;
}

function formatSummaryLine(events: RunEvent[], stats: RunSummary): string {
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
  return `Summary: ${summaryParts.join(" · ")}`;
}

/** Render a chronological execution tree with subagent nesting, tool timing, optional filtering, and summary footer. */
export function formatTimeline(
  events: RunEvent[],
  options?: TimelineFilterOptions,
): string {
  if (events.length === 0) return "No events.";

  const entries = buildTimelineEntries(events, options);
  if (entries.length === 0) return "No matching events.";
  const lines = entries.map((e) => `${e.rel} ${e.indent}${e.text}`);
  const statsEvents =
    options?.runId !== undefined
      ? events.filter((ev) => matchesTimelineRunId(ev, options.runId!))
      : events;
  const stats = computeStats(statsEvents);
  lines.push(formatSummaryLine(statsEvents, stats));
  return lines.join("\n");
}

// ── Reports (Markdown & HTML5) ────────────────────────────────────────────

function findRootRunId(events: RunEvent[]): string | null {
  for (const ev of events) {
    if (ev.type === "run:start" && !ev.parentRunId) return ev.runId;
  }
  for (const ev of events) {
    if ("runId" in ev && typeof ev.runId === "string" && ev.runId.length > 0) {
      return ev.runId;
    }
  }
  return null;
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

function formatInt(n: number): string {
  return n.toLocaleString("en-US");
}

function sortToolMetrics(
  metrics: Record<string, ToolLatencyStats>,
): Array<[string, ToolLatencyStats]> {
  return Object.entries(metrics).sort((a, b) => {
    if (b[1].count !== a[1].count) return b[1].count - a[1].count;
    return a[0].localeCompare(b[0]);
  });
}

function makeCodeFence(content: string): string {
  let maxRun = 0;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

/**
 * Render a structured Markdown execution report containing a run summary table,
 * per-tool latency & error table, and chronological execution timeline code block.
 */
export function formatMarkdownReport(events: RunEvent[]): string {
  const stats = computeStats(events);
  const toolMetrics = sortToolMetrics(computeToolMetrics(events));
  const timeline = formatTimeline(events);
  const runId = findRootRunId(events);

  const lines: string[] = ["# Helm Execution Report", ""];

  lines.push("## Run Summary", "");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  if (runId !== null) {
    lines.push(`| Run ID | \`${escapeMarkdownCell(runId)}\` |`);
  }
  lines.push(`| Events | ${formatInt(events.length)} |`);
  lines.push(`| Turns | ${formatInt(stats.turnCount)} |`);
  lines.push(
    `| Duration | ${stats.durationMs !== null ? formatMs(stats.durationMs) : "N/A"} |`,
  );
  const exitLabel =
    stats.exitCode !== null
      ? stats.cancelled
        ? `${stats.exitCode} (cancelled: ${stats.cancelledReason ?? "unknown"})`
        : String(stats.exitCode)
      : stats.cancelled
        ? `N/A (cancelled: ${stats.cancelledReason ?? "unknown"})`
        : "N/A";
  lines.push(`| Exit Code | ${escapeMarkdownCell(exitLabel)} |`);
  if (stats.subagentCount !== undefined && stats.subagentCount > 0) {
    lines.push(`| Subagents | ${formatInt(stats.subagentCount)} |`);
  }

  if (stats.totalInputTokens !== undefined || stats.totalOutputTokens !== undefined) {
    const inTok = stats.totalInputTokens ?? 0;
    const outTok = stats.totalOutputTokens ?? 0;
    lines.push(`| Input Tokens | ${formatInt(inTok)} |`);
    if (stats.totalCachedTokens !== undefined) {
      const hitPct =
        inTok > 0
          ? ` (${(Math.min(1, Math.max(0, stats.totalCachedTokens / inTok)) * 100).toFixed(1)}%)`
          : "";
      lines.push(`| Cached Tokens | ${formatInt(stats.totalCachedTokens)}${hitPct} |`);
    }
    lines.push(`| Output Tokens | ${formatInt(outTok)} |`);
    if (stats.totalReasoningTokens !== undefined) {
      lines.push(`| Reasoning Tokens | ${formatInt(stats.totalReasoningTokens)} |`);
    }
  } else {
    lines.push("| Tokens | N/A |");
  }

  lines.push(
    `| Cost | ${stats.totalCostUsd !== undefined ? `$${stats.totalCostUsd.toFixed(6)}` : "N/A"} |`,
  );

  const errCats = Object.entries(stats.errorsByCategory)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([cat, count]) => `${cat}: ${count}`);
  const errLabel =
    errCats.length > 0 ? `${stats.errorCount} (${errCats.join(", ")})` : String(stats.errorCount);
  lines.push(`| Errors | ${escapeMarkdownCell(errLabel)} |`);

  const retryLabel = stats.retryExhausted
    ? `${stats.retryAttemptCount} (exhausted)`
    : String(stats.retryAttemptCount);
  lines.push(`| Retries | ${retryLabel} |`);

  lines.push("", "## Tool Latency & Errors", "");
  if (toolMetrics.length === 0) {
    lines.push("_No tool calls recorded._");
  } else {
    lines.push("| Tool | Calls | Errors | Avg | P50 | P95 | Max |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const [toolName, m] of toolMetrics) {
      lines.push(
        `| \`${escapeMarkdownCell(toolName)}\` | ${formatInt(m.count)} | ${formatInt(m.errorCount)} | ${formatMs(m.avgMs)} | ${formatMs(m.p50Ms)} | ${formatMs(m.p95Ms)} | ${formatMs(m.maxMs)} |`,
      );
    }
  }

  if (stats.subagentStats && stats.subagentStats.runs.length > 0) {
    lines.push("", "## Subagents", "");
    lines.push("| Subagent | Parent | Exit | Turns | Duration | Tokens (in/out) | Cost | Flags |");
    lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |");
    for (const r of stats.subagentStats.runs) {
      const flags: string[] = [];
      if (r.timedOut) flags.push("timed_out");
      if (r.budgetExceeded) flags.push("budget_exceeded");
      const flagLabel = flags.length > 0 ? flags.join(", ") : "-";
      const parentCell = r.parentRunId ? `\`${escapeMarkdownCell(r.parentRunId)}\`` : "-";
      const exitCell = r.exitCode !== null ? String(r.exitCode) : "N/A";
      const durCell = r.durationMs !== null ? formatMs(r.durationMs) : "N/A";
      const tokCell = `${formatInt(r.inputTokens)} / ${formatInt(r.outputTokens)}`;
      const costCell = `$${r.costUsd.toFixed(6)}`;
      lines.push(
        `| \`${escapeMarkdownCell(r.runId)}\` | ${parentCell} | ${exitCell} | ${formatInt(r.turns)} | ${durCell} | ${tokCell} | ${costCell} | ${flagLabel} |`,
      );
    }
  }

  lines.push("", "## Execution Timeline", "");
  const fence = makeCodeFence(timeline);
  lines.push(`${fence}text`, timeline, fence);

  return lines.join("\n");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Render a self-contained, zero-external-dependency HTML5 execution report
 * with embedded CSS, KPI cards, token/cache/cost breakdown, per-tool latency
 * & error table, and color-coded execution timeline. All dynamic fields are
 * strictly HTML-escaped against XSS.
 */
export function formatHtmlReport(events: RunEvent[]): string {
  const stats = computeStats(events);
  const toolMetrics = sortToolMetrics(computeToolMetrics(events));
  const timelineEntries = buildTimelineEntries(events);
  const runId = findRootRunId(events);

  const totalToolCalls = Object.values(stats.toolCallCounts).reduce((a, b) => a + b, 0);
  const totalToolErrors = toolMetrics.reduce((sum, [, m]) => sum + m.errorCount, 0);

  let statusClass = "badge-neutral";
  let statusText = "INCOMPLETE";
  if (stats.cancelled) {
    statusClass = "badge-warn";
    statusText = `CANCELLED (${stats.cancelledReason ?? "unknown"})`;
  } else if (stats.exitCode === 0) {
    statusClass = "badge-ok";
    statusText = "EXIT 0";
  } else if (stats.exitCode !== null) {
    statusClass = "badge-err";
    statusText = `EXIT ${stats.exitCode}`;
  }

  const titleSuffix = runId ? ` — ${escapeHtml(runId)}` : "";
  const durationLabel = stats.durationMs !== null ? formatMs(stats.durationMs) : "N/A";
  const costLabel = stats.totalCostUsd !== undefined ? `$${stats.totalCostUsd.toFixed(6)}` : "N/A";
  const exitCardVal = stats.exitCode !== null ? String(stats.exitCode) : "N/A";
  const retrySub = stats.retryExhausted
    ? `${stats.retryAttemptCount} retries (exhausted)`
    : `${stats.retryAttemptCount} retries`;

  const hasTokens =
    stats.totalInputTokens !== undefined || stats.totalOutputTokens !== undefined;
  const inTok = stats.totalInputTokens ?? 0;
  const cachedTok = stats.totalCachedTokens ?? 0;
  const uncachedIn = Math.max(0, inTok - cachedTok);
  const outTok = stats.totalOutputTokens ?? 0;
  const reasonTok = stats.totalReasoningTokens ?? 0;
  const cacheHitPct =
    inTok > 0 && cachedTok > 0
      ? Math.min(100, Math.max(0, (cachedTok / inTok) * 100))
      : 0;

  const tokenSectionHtml = hasTokens
    ? `<div class="token-grid">
        <div class="token-stat"><span class="label">Input Tokens</span><span class="val">${escapeHtml(formatInt(inTok))}</span></div>
        <div class="token-stat"><span class="label">Uncached Input</span><span class="val">${escapeHtml(formatInt(uncachedIn))}</span></div>
        <div class="token-stat"><span class="label">Cached Input</span><span class="val">${escapeHtml(formatInt(cachedTok))} (${cacheHitPct.toFixed(1)}%)</span></div>
        <div class="token-stat"><span class="label">Output Tokens</span><span class="val">${escapeHtml(formatInt(outTok))}</span></div>
        <div class="token-stat"><span class="label">Reasoning Tokens</span><span class="val">${escapeHtml(formatInt(reasonTok))}</span></div>
        <div class="token-stat"><span class="label">Total Cost</span><span class="val">${escapeHtml(costLabel)}</span></div>
      </div>
      <div class="cache-meter" aria-label="Prompt cache hit ratio">
        <div class="cache-meter-header"><span>Cache Hit Ratio</span><span>${cacheHitPct.toFixed(1)}%</span></div>
        <div class="cache-bar"><div class="cache-bar-fill" style="width:${cacheHitPct.toFixed(1)}%"></div></div>
      </div>`
    : `<p class="empty">No token usage recorded.</p>`;

  const toolSectionHtml =
    toolMetrics.length === 0
      ? `<p class="empty">No tool calls recorded.</p>`
      : `<div class="table-wrap"><table class="data-table">
          <thead>
            <tr>
              <th>Tool</th>
              <th class="num">Calls</th>
              <th class="num">Errors</th>
              <th class="num">Error Rate</th>
              <th class="num">Avg</th>
              <th class="num">P50</th>
              <th class="num">P95</th>
              <th class="num">Max</th>
            </tr>
          </thead>
          <tbody>
            ${toolMetrics
              .map(([name, m]) => {
                const errRate = m.count > 0 ? `${((m.errorCount / m.count) * 100).toFixed(1)}%` : "0.0%";
                const errCell =
                  m.errorCount > 0
                    ? `<span class="badge badge-err">${escapeHtml(formatInt(m.errorCount))}</span>`
                    : `<span class="muted">0</span>`;
                return `<tr>
              <td><code>${escapeHtml(name)}</code></td>
              <td class="num">${escapeHtml(formatInt(m.count))}</td>
              <td class="num">${errCell}</td>
              <td class="num">${escapeHtml(errRate)}</td>
              <td class="num">${escapeHtml(formatMs(m.avgMs))}</td>
              <td class="num">${escapeHtml(formatMs(m.p50Ms))}</td>
              <td class="num">${escapeHtml(formatMs(m.p95Ms))}</td>
              <td class="num">${escapeHtml(formatMs(m.maxMs))}</td>
            </tr>`;
              })
              .join("\n")}
          </tbody>
        </table></div>`;

  const subagentsSectionHtml =
    stats.subagentStats && stats.subagentStats.runs.length > 0
      ? `<section>
    <h2>Subagents</h2>
    <div class="table-wrap"><table class="data-table">
      <thead>
        <tr>
          <th>Subagent</th>
          <th>Parent</th>
          <th class="num">Exit</th>
          <th class="num">Turns</th>
          <th class="num">Duration</th>
          <th class="num">Tokens (in/out)</th>
          <th class="num">Cost</th>
          <th>Flags</th>
        </tr>
      </thead>
      <tbody>
        ${stats.subagentStats.runs
          .map((r) => {
            const flags: string[] = [];
            if (r.timedOut) flags.push("timed_out");
            if (r.budgetExceeded) flags.push("budget_exceeded");
            const exitCell =
              r.exitCode === 0
                ? `<span class="badge badge-ok">0</span>`
                : r.exitCode !== null
                  ? `<span class="badge badge-err">${escapeHtml(String(r.exitCode))}</span>`
                  : `<span class="muted">N/A</span>`;
            const flagsCell =
              flags.length > 0
                ? `<span class="badge badge-warn">${escapeHtml(flags.join(", "))}</span>`
                : `<span class="muted">-</span>`;
            return `<tr>
          <td><code>${escapeHtml(r.runId)}</code></td>
          <td>${r.parentRunId ? `<code>${escapeHtml(r.parentRunId)}</code>` : `<span class="muted">-</span>`}</td>
          <td class="num">${exitCell}</td>
          <td class="num">${escapeHtml(formatInt(r.turns))}</td>
          <td class="num">${escapeHtml(r.durationMs !== null ? formatMs(r.durationMs) : "N/A")}</td>
          <td class="num">${escapeHtml(`${formatInt(r.inputTokens)} / ${formatInt(r.outputTokens)}`)}</td>
          <td class="num">${escapeHtml(`$${r.costUsd.toFixed(6)}`)}</td>
          <td>${flagsCell}</td>
        </tr>`;
          })
          .join("\n")}
      </tbody>
    </table></div>
  </section>`
      : "";

  const timelineHtml =
    timelineEntries.length === 0
      ? `<p class="empty">No events.</p>`
      : `<div class="timeline">
          ${timelineEntries
            .map(
              (entry) =>
                `<div class="tl-row tl-${entry.kind}"><span class="tl-time">${escapeHtml(entry.rel)}</span><span class="tl-msg">${escapeHtml(entry.indent + entry.text)}</span></div>`,
            )
            .join("\n")}
          <div class="tl-summary">${escapeHtml(formatSummaryLine(events, stats))}</div>
        </div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Helm Execution Report${titleSuffix}</title>
<style>
  :root {
    --bg: #0f172a;
    --surface: #1e293b;
    --surface-alt: #0b1220;
    --border: #334155;
    --text: #e2e8f0;
    --muted: #94a3b8;
    --accent: #38bdf8;
    --ok: #34d399;
    --warn: #fbbf24;
    --err: #f87171;
    --purple: #c084fc;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f8fafc;
      --surface: #ffffff;
      --surface-alt: #f1f5f9;
      --border: #cbd5e1;
      --text: #0f172a;
      --muted: #475569;
      --accent: #0284c7;
      --ok: #059669;
      --warn: #d97706;
      --err: #dc2626;
      --purple: #7c3aed;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 24px;
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    line-height: 1.5;
  }
  .container { max-width: 1120px; margin: 0 auto; }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 24px;
    padding-bottom: 16px;
    border-bottom: 1px solid var(--border);
  }
  h1 { margin: 0; font-size: 1.5rem; font-weight: 700; letter-spacing: -0.01em; }
  h2 { margin: 0 0 12px 0; font-size: 1.05rem; font-weight: 600; }
  .header-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .run-id {
    font-family: var(--mono);
    font-size: 0.85rem;
    padding: 3px 8px;
    border-radius: 6px;
    background: var(--surface);
    border: 1px solid var(--border);
  }
  .badge {
    display: inline-block;
    font-size: 0.75rem;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
    font-family: var(--mono);
  }
  .badge-ok { background: rgba(52, 211, 153, 0.16); color: var(--ok); border: 1px solid rgba(52, 211, 153, 0.35); }
  .badge-err { background: rgba(248, 113, 113, 0.16); color: var(--err); border: 1px solid rgba(248, 113, 113, 0.35); }
  .badge-warn { background: rgba(251, 191, 36, 0.16); color: var(--warn); border: 1px solid rgba(251, 191, 36, 0.35); }
  .badge-neutral { background: rgba(148, 163, 184, 0.16); color: var(--muted); border: 1px solid var(--border); }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    gap: 12px;
    margin-bottom: 24px;
  }
  .kpi-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 14px 16px;
  }
  .kpi-label { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
  .kpi-value { font-size: 1.35rem; font-weight: 700; margin-top: 4px; font-family: var(--mono); }
  .kpi-sub { font-size: 0.78rem; color: var(--muted); margin-top: 2px; }
  section {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 18px;
    margin-bottom: 20px;
  }
  .token-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 10px;
    margin-bottom: 14px;
  }
  .token-stat {
    background: var(--surface-alt);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .token-stat .label { font-size: 0.75rem; color: var(--muted); }
  .token-stat .val { font-family: var(--mono); font-weight: 600; font-size: 0.95rem; }
  .cache-meter-header { display: flex; justify-content: space-between; font-size: 0.8rem; color: var(--muted); margin-bottom: 6px; }
  .cache-bar { height: 8px; background: var(--surface-alt); border-radius: 999px; overflow: hidden; border: 1px solid var(--border); }
  .cache-bar-fill { height: 100%; background: linear-gradient(90deg, var(--accent), var(--ok)); }
  .table-wrap { overflow-x: auto; }
  .data-table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
  .data-table th, .data-table td { padding: 8px 10px; border-bottom: 1px solid var(--border); text-align: left; }
  .data-table th { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
  .data-table th.num, .data-table td.num { text-align: right; font-family: var(--mono); }
  .data-table code { font-family: var(--mono); font-size: 0.85rem; }
  .muted { color: var(--muted); }
  .empty { margin: 0; color: var(--muted); font-style: italic; font-size: 0.9rem; }
  .timeline {
    font-family: var(--mono);
    font-size: 0.82rem;
    background: var(--surface-alt);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 0;
    overflow-x: auto;
  }
  .tl-row {
    display: flex;
    gap: 12px;
    padding: 2px 12px;
    white-space: pre-wrap;
    word-break: break-word;
    border-left: 3px solid transparent;
  }
  .tl-time { color: var(--muted); flex: 0 0 auto; user-select: none; }
  .tl-msg { flex: 1 1 auto; }
  .tl-lifecycle { border-left-color: var(--accent); color: var(--accent); font-weight: 600; }
  .tl-turn { border-left-color: var(--purple); color: var(--purple); }
  .tl-tool-call { border-left-color: var(--accent); }
  .tl-tool-ok { border-left-color: var(--ok); color: var(--ok); }
  .tl-tool-error { border-left-color: var(--err); color: var(--err); background: rgba(248, 113, 113, 0.08); }
  .tl-assistant { border-left-color: var(--text); }
  .tl-retry { border-left-color: var(--warn); color: var(--warn); }
  .tl-compaction { border-left-color: var(--purple); color: var(--purple); }
  .tl-checkpoint { border-left-color: var(--muted); color: var(--muted); }
  .tl-subagent { border-left-color: var(--purple); color: var(--purple); }
  .tl-error { border-left-color: var(--err); color: var(--err); background: rgba(248, 113, 113, 0.1); }
  .tl-usage { border-left-color: var(--ok); color: var(--muted); }
  .tl-summary {
    margin-top: 8px;
    padding: 8px 12px 2px;
    border-top: 1px solid var(--border);
    color: var(--muted);
    font-weight: 600;
  }
</style>
</head>
<body>
<div class="container">
  <header>
    <h1>Helm Execution Report</h1>
    <div class="header-meta">
      ${runId ? `<span class="run-id">${escapeHtml(runId)}</span>` : ""}
      <span class="badge ${statusClass}">${escapeHtml(statusText)}</span>
      <span class="badge badge-neutral">${escapeHtml(formatInt(events.length))} events</span>
    </div>
  </header>

  <div class="kpi-grid">
    <div class="kpi-card">
      <div class="kpi-label">Turns</div>
      <div class="kpi-value">${escapeHtml(formatInt(stats.turnCount))}</div>
      <div class="kpi-sub">${stats.subagentCount ? `${escapeHtml(formatInt(stats.subagentCount))} subagent(s)` : "single agent"}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Duration</div>
      <div class="kpi-value">${escapeHtml(durationLabel)}</div>
      <div class="kpi-sub">Exit code: ${escapeHtml(exitCardVal)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Tool Calls</div>
      <div class="kpi-value">${escapeHtml(formatInt(totalToolCalls))}</div>
      <div class="kpi-sub">${escapeHtml(formatInt(totalToolErrors))} tool error(s)</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Total Cost</div>
      <div class="kpi-value">${escapeHtml(costLabel)}</div>
      <div class="kpi-sub">${hasTokens ? `${escapeHtml(formatInt(inTok))} in / ${escapeHtml(formatInt(outTok))} out` : "no usage"}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Errors</div>
      <div class="kpi-value">${escapeHtml(formatInt(stats.errorCount))}</div>
      <div class="kpi-sub">${escapeHtml(retrySub)}</div>
    </div>
  </div>

  <section>
    <h2>Token, Cache &amp; Cost Breakdown</h2>
    ${tokenSectionHtml}
  </section>

  <section>
    <h2>Tool Latency &amp; Errors</h2>
    ${toolSectionHtml}
  </section>

  ${subagentsSectionHtml}

  <section>
    <h2>Execution Timeline</h2>
    ${timelineHtml}
  </section>
</div>
</body>
</html>`;
}

// ── A/B Run Comparison ────────────────────────────────────────────────────

export interface MetricDelta {
  baseline: number | null;
  candidate: number | null;
  /** Candidate minus baseline (`null` when either side is `null`). */
  delta: number | null;
  /** Percentage change `((candidate - baseline) / baseline) * 100`, or `null` when baseline is `0` or either side is `null`. */
  pctChange: number | null;
}

export interface ToolComparisonEntry {
  toolName: string;
  baselineCount: number;
  candidateCount: number;
  countDelta: number;
  countPctChange: number | null;
  baselineErrorCount: number;
  candidateErrorCount: number;
  errorCountDelta: number;
  baselineAvgMs: number;
  candidateAvgMs: number;
  avgMsDelta: number;
  avgMsPctChange: number | null;
}

export interface RunComparisonSide {
  runId: string | null;
  summary: RunSummary;
  cacheHitRate: number;
  toolMetrics: Record<string, ToolLatencyStats>;
}

export interface RunComparison {
  baseline: RunComparisonSide;
  candidate: RunComparisonSide;
  deltas: {
    turns: MetricDelta;
    durationMs: MetricDelta;
    exitCode: { baseline: number | null; candidate: number | null; changed: boolean };
    subagents: MetricDelta;
    errorCount: MetricDelta;
    retryAttemptCount: MetricDelta;
    totalInputTokens: MetricDelta;
    totalCachedTokens: MetricDelta;
    totalOutputTokens: MetricDelta;
    totalReasoningTokens: MetricDelta;
    cacheHitRate: MetricDelta;
    totalCostUsd: MetricDelta;
  };
  tools: Record<string, ToolComparisonEntry>;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function computeCacheHitRate(summary: RunSummary): number {
  const inTok = summary.totalInputTokens ?? 0;
  const cachedTok = summary.totalCachedTokens ?? 0;
  if (inTok <= 0 || cachedTok <= 0) return 0;
  return roundTo(Math.min(1, Math.max(0, cachedTok / inTok)), 6);
}

function computeMetricDelta(
  baseline: number | null,
  candidate: number | null,
  decimals = 6,
): MetricDelta {
  if (baseline === null || candidate === null) {
    return { baseline, candidate, delta: null, pctChange: null };
  }
  const b = roundTo(baseline, decimals);
  const c = roundTo(candidate, decimals);
  const delta = roundTo(candidate - baseline, decimals);
  const pctChange =
    baseline === 0 ? null : roundTo(((candidate - baseline) / baseline) * 100, 2);
  return { baseline: b, candidate: c, delta, pctChange };
}

/**
 * Compare two journal event streams (baseline vs candidate) across run metrics,
 * token/cache/cost totals, and per-tool call counts, errors, and average latencies.
 */
export function compareRuns(
  baselineEvents: RunEvent[],
  candidateEvents: RunEvent[],
): RunComparison {
  const baseSummary = computeStats(baselineEvents);
  const candSummary = computeStats(candidateEvents);
  const baseTools = computeToolMetrics(baselineEvents);
  const candTools = computeToolMetrics(candidateEvents);
  const baseHitRate = computeCacheHitRate(baseSummary);
  const candHitRate = computeCacheHitRate(candSummary);

  const allToolNames = Array.from(
    new Set([...Object.keys(baseTools), ...Object.keys(candTools)]),
  ).sort((a, b) => a.localeCompare(b));

  const tools: Record<string, ToolComparisonEntry> = {};
  for (const toolName of allToolNames) {
    const b = baseTools[toolName];
    const c = candTools[toolName];
    const baselineCount = b?.count ?? 0;
    const candidateCount = c?.count ?? 0;
    const countDelta = candidateCount - baselineCount;
    const countPctChange =
      baselineCount === 0 ? null : roundTo((countDelta / baselineCount) * 100, 2);

    const baselineErrorCount = b?.errorCount ?? 0;
    const candidateErrorCount = c?.errorCount ?? 0;
    const errorCountDelta = candidateErrorCount - baselineErrorCount;

    const baselineAvgMs = b?.avgMs ?? 0;
    const candidateAvgMs = c?.avgMs ?? 0;
    const avgMsDelta = roundMs(candidateAvgMs - baselineAvgMs);
    const avgMsPctChange =
      baselineAvgMs === 0 ? null : roundTo((avgMsDelta / baselineAvgMs) * 100, 2);

    tools[toolName] = {
      toolName,
      baselineCount,
      candidateCount,
      countDelta,
      countPctChange,
      baselineErrorCount,
      candidateErrorCount,
      errorCountDelta,
      baselineAvgMs,
      candidateAvgMs,
      avgMsDelta,
      avgMsPctChange,
    };
  }

  return {
    baseline: {
      runId: findRootRunId(baselineEvents),
      summary: baseSummary,
      cacheHitRate: baseHitRate,
      toolMetrics: baseTools,
    },
    candidate: {
      runId: findRootRunId(candidateEvents),
      summary: candSummary,
      cacheHitRate: candHitRate,
      toolMetrics: candTools,
    },
    deltas: {
      turns: computeMetricDelta(baseSummary.turnCount, candSummary.turnCount, 0),
      durationMs: computeMetricDelta(baseSummary.durationMs, candSummary.durationMs, 2),
      exitCode: {
        baseline: baseSummary.exitCode,
        candidate: candSummary.exitCode,
        changed: baseSummary.exitCode !== candSummary.exitCode,
      },
      subagents: computeMetricDelta(
        baseSummary.subagentCount ?? 0,
        candSummary.subagentCount ?? 0,
        0,
      ),
      errorCount: computeMetricDelta(baseSummary.errorCount, candSummary.errorCount, 0),
      retryAttemptCount: computeMetricDelta(
        baseSummary.retryAttemptCount,
        candSummary.retryAttemptCount,
        0,
      ),
      totalInputTokens: computeMetricDelta(
        baseSummary.totalInputTokens ?? 0,
        candSummary.totalInputTokens ?? 0,
        0,
      ),
      totalCachedTokens: computeMetricDelta(
        baseSummary.totalCachedTokens ?? 0,
        candSummary.totalCachedTokens ?? 0,
        0,
      ),
      totalOutputTokens: computeMetricDelta(
        baseSummary.totalOutputTokens ?? 0,
        candSummary.totalOutputTokens ?? 0,
        0,
      ),
      totalReasoningTokens: computeMetricDelta(
        baseSummary.totalReasoningTokens ?? 0,
        candSummary.totalReasoningTokens ?? 0,
        0,
      ),
      cacheHitRate: computeMetricDelta(baseHitRate, candHitRate, 6),
      totalCostUsd: computeMetricDelta(
        baseSummary.totalCostUsd ?? 0,
        candSummary.totalCostUsd ?? 0,
        6,
      ),
    },
    tools,
  };
}

function formatSignedInt(delta: number | null): string {
  if (delta === null) return "N/A";
  if (delta === 0) return "0";
  return delta > 0 ? `+${formatInt(delta)}` : `-${formatInt(Math.abs(delta))}`;
}

function formatSignedMs(delta: number | null): string {
  if (delta === null) return "N/A";
  if (delta === 0) return "0ms";
  const sign = delta > 0 ? "+" : "-";
  return `${sign}${formatMs(Math.abs(delta))}`;
}

function formatSignedUsd(delta: number | null): string {
  if (delta === null) return "N/A";
  if (delta === 0) return "$0.000000";
  const sign = delta > 0 ? "+" : "-";
  return `${sign}$${Math.abs(delta).toFixed(6)}`;
}

function formatSignedPct(pct: number | null): string {
  if (pct === null) return "N/A";
  if (pct === 0) return "0.0%";
  const sign = pct > 0 ? "+" : "-";
  return `${sign}${Math.abs(pct).toFixed(1)}%`;
}

function formatPctPoints(delta: number | null): string {
  if (delta === null) return "N/A";
  const pp = roundTo(delta * 100, 1);
  if (pp === 0) return "0.0pp";
  const sign = pp > 0 ? "+" : "-";
  return `${sign}${Math.abs(pp).toFixed(1)}pp`;
}

/**
 * Render a structured Markdown A/B comparison report table for two runs.
 */
export function formatComparisonMarkdown(
  comparison: RunComparison,
  labels?: { baseline?: string; candidate?: string },
): string {
  const baseLabel = escapeMarkdownCell(
    labels?.baseline ?? comparison.baseline.runId ?? "Baseline",
  );
  const candLabel = escapeMarkdownCell(
    labels?.candidate ?? comparison.candidate.runId ?? "Candidate",
  );
  const d = comparison.deltas;
  const hasSubagents =
    (d.subagents.baseline ?? 0) > 0 || (d.subagents.candidate ?? 0) > 0;

  const lines: string[] = [
    "# Helm Run Comparison",
    "",
    `Comparing **${baseLabel}** (baseline) vs **${candLabel}** (candidate).`,
    "",
    "## Summary Comparison",
    "",
    `| Metric | ${baseLabel} | ${candLabel} | Delta | % Change |`,
    "| --- | ---: | ---: | ---: | ---: |",
    `| Turns | ${formatInt(d.turns.baseline ?? 0)} | ${formatInt(d.turns.candidate ?? 0)} | ${formatSignedInt(d.turns.delta)} | ${formatSignedPct(d.turns.pctChange)} |`,
    `| Duration | ${d.durationMs.baseline !== null ? formatMs(d.durationMs.baseline) : "N/A"} | ${d.durationMs.candidate !== null ? formatMs(d.durationMs.candidate) : "N/A"} | ${formatSignedMs(d.durationMs.delta)} | ${formatSignedPct(d.durationMs.pctChange)} |`,
    `| Exit Code | ${d.exitCode.baseline !== null ? String(d.exitCode.baseline) : "N/A"} | ${d.exitCode.candidate !== null ? String(d.exitCode.candidate) : "N/A"} | ${d.exitCode.changed ? "changed" : "unchanged"} | - |`,
    ...(hasSubagents
      ? [
          `| Subagents | ${formatInt(d.subagents.baseline ?? 0)} | ${formatInt(d.subagents.candidate ?? 0)} | ${formatSignedInt(d.subagents.delta)} | ${formatSignedPct(d.subagents.pctChange)} |`,
        ]
      : []),
    `| Errors | ${formatInt(d.errorCount.baseline ?? 0)} | ${formatInt(d.errorCount.candidate ?? 0)} | ${formatSignedInt(d.errorCount.delta)} | ${formatSignedPct(d.errorCount.pctChange)} |`,
    `| Retries | ${formatInt(d.retryAttemptCount.baseline ?? 0)} | ${formatInt(d.retryAttemptCount.candidate ?? 0)} | ${formatSignedInt(d.retryAttemptCount.delta)} | ${formatSignedPct(d.retryAttemptCount.pctChange)} |`,
    `| Input Tokens | ${formatInt(d.totalInputTokens.baseline ?? 0)} | ${formatInt(d.totalInputTokens.candidate ?? 0)} | ${formatSignedInt(d.totalInputTokens.delta)} | ${formatSignedPct(d.totalInputTokens.pctChange)} |`,
    `| Cached Tokens | ${formatInt(d.totalCachedTokens.baseline ?? 0)} | ${formatInt(d.totalCachedTokens.candidate ?? 0)} | ${formatSignedInt(d.totalCachedTokens.delta)} | ${formatSignedPct(d.totalCachedTokens.pctChange)} |`,
    `| Cache Hit Rate | ${((d.cacheHitRate.baseline ?? 0) * 100).toFixed(1)}% | ${((d.cacheHitRate.candidate ?? 0) * 100).toFixed(1)}% | ${formatPctPoints(d.cacheHitRate.delta)} | ${formatSignedPct(d.cacheHitRate.pctChange)} |`,
    `| Output Tokens | ${formatInt(d.totalOutputTokens.baseline ?? 0)} | ${formatInt(d.totalOutputTokens.candidate ?? 0)} | ${formatSignedInt(d.totalOutputTokens.delta)} | ${formatSignedPct(d.totalOutputTokens.pctChange)} |`,
    `| Reasoning Tokens | ${formatInt(d.totalReasoningTokens.baseline ?? 0)} | ${formatInt(d.totalReasoningTokens.candidate ?? 0)} | ${formatSignedInt(d.totalReasoningTokens.delta)} | ${formatSignedPct(d.totalReasoningTokens.pctChange)} |`,
    `| Cost | $${(d.totalCostUsd.baseline ?? 0).toFixed(6)} | $${(d.totalCostUsd.candidate ?? 0).toFixed(6)} | ${formatSignedUsd(d.totalCostUsd.delta)} | ${formatSignedPct(d.totalCostUsd.pctChange)} |`,
    "",
    "## Tool Comparison",
    "",
  ];

  const toolEntries = Object.values(comparison.tools);
  if (toolEntries.length === 0) {
    lines.push("_No tool calls recorded in either run._");
  } else {
    lines.push(
      `| Tool | ${baseLabel} Calls | ${candLabel} Calls | Call Delta | ${baseLabel} Avg | ${candLabel} Avg | Avg Delta |`,
    );
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const t of toolEntries) {
      const countPct =
        t.countPctChange !== null ? ` (${formatSignedPct(t.countPctChange)})` : "";
      const avgPct =
        t.avgMsPctChange !== null ? ` (${formatSignedPct(t.avgMsPctChange)})` : "";
      lines.push(
        `| \`${escapeMarkdownCell(t.toolName)}\` | ${formatInt(t.baselineCount)} | ${formatInt(t.candidateCount)} | ${formatSignedInt(t.countDelta)}${countPct} | ${formatMs(t.baselineAvgMs)} | ${formatMs(t.candidateAvgMs)} | ${formatSignedMs(t.avgMsDelta)}${avgPct} |`,
      );
    }
  }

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
