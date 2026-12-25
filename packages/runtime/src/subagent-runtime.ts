import { type Provider, type Tool, type RunEvent, JsonlJournal, RiskLevel } from "@helm/core";
import { AgentLoop, type AgentLoopOptions } from "./agent-loop.js";
import { ToolRuntime } from "./tool-runtime.js";
import type { PermissionRuntime } from "./permission-runtime.js";
import type { PermissionPolicy } from "@helm/core";

// ── Types ───────────────────────────────────────────────────────────────────

export interface SubagentSpawnArgs {
  /** Task description for the subagent. */
  task: string;
  /**
   * Tool names to restrict the subagent to.
   * When omitted, the subagent inherits all parent tools.
   */
  tools?: string[];
  /** Optional wall-clock timeout cap in ms (clamped to never exceed runtime timeoutMs). */
  timeoutMs?: number;
  /** Optional USD cost budget cap (clamped to never exceed runtime maxCostUsd). */
  maxCostUsd?: number;
}

export interface SubagentResult {
  exitCode: number;
  /** Structured summary of the subagent's work. */
  summary: string;
  /** Journal events from the child agent. */
  events: Record<string, unknown>[];
  /** The spawned child's unique runId. */
  childRunId?: string;
  /** Number of turns executed by this direct child runId. */
  turns?: number;
  /** Wall-clock duration of the subagent run in ms. */
  durationMs?: number;
  /** Input tokens consumed by this direct child runId. */
  inputTokens?: number;
  /** Output tokens consumed by this direct child runId. */
  outputTokens?: number;
  /** Total cost in USD consumed by this direct child runId. */
  costUsd?: number;
  /** True if the subagent was terminated due to its timeoutMs cap. */
  timedOut?: boolean;
  /** True if the subagent was terminated due to its maxCostUsd cap. */
  budgetExceeded?: boolean;
}

export interface SubagentRuntimeOptions {
  /** Shared provider for all subagents. */
  provider: Provider;
  /** Journal file path for all agents (same file for tree consolidation). */
  journalPath: string;
  /** Parent's tool runtime for tool inheritance. */
  toolRuntime: ToolRuntime;
  /** Parent's permission runtime for permission inheritance. */
  permissionRuntime?: PermissionRuntime;
  /** Parent's permission policy for inheritance. */
  permissionPolicy?: PermissionPolicy;
  /** Maximum subagent nesting depth (default: 3). */
  maxDepth?: number;
  /** External AbortSignal from parent for cancellation propagation. */
  signal?: AbortSignal;
  /** Optional AgentLoop options overrides (maxTurns, etc.). */
  agentLoopOptions?: Partial<AgentLoopOptions>;
  /** Optional observer invoked for every journal event emitted by a spawned child. */
  onEvent?: (event: RunEvent) => void | Promise<void>;
  /** Optional wall-clock timeout cap in ms for spawned subagents. */
  timeoutMs?: number;
  /** Optional USD cost cap for spawned subagents (direct child usage:record events). */
  maxCostUsd?: number;
}

export interface SubagentSpawnLimits {
  timeoutMs?: number;
  maxCostUsd?: number;
}

const MAX_TIMER_MS = 2_147_483_647;

function clampPositiveCap(
  requested: number | undefined,
  runtimeCap: number | undefined,
): number | undefined {
  const validReq =
    requested !== undefined && Number.isFinite(requested) && requested > 0
      ? requested
      : undefined;
  const validCap =
    runtimeCap !== undefined && Number.isFinite(runtimeCap) && runtimeCap > 0
      ? runtimeCap
      : undefined;
  if (validReq !== undefined && validCap !== undefined) {
    return Math.min(validReq, validCap);
  }
  return validReq ?? validCap;
}

// ── SubagentRuntime ─────────────────────────────────────────────────────────

export class SubagentRuntime {
  readonly maxDepth: number;
  private spawnCounts = new Map<string, number>();

  constructor(private opts: SubagentRuntimeOptions) {
    this.maxDepth = opts.maxDepth ?? 3;
  }

  /**
   * Spawn a subagent to execute a task.
   *
   * @param task - The task description for the subagent.
   * @param parentRunId - The parent agent's runId.
   * @param currentDepth - Current nesting depth (0 for top-level).
   * @param allowedTools - Tool names to allow (undefined = all parent tools, [] = no tools).
   * @param signal - Optional per-call AbortSignal (combined with runtime's signal).
   * @param limits - Optional per-call timeoutMs / maxCostUsd (clamped to never exceed runtime caps).
   */
  async spawn(
    task: string,
    parentRunId: string,
    currentDepth: number,
    allowedTools?: string[],
    signal?: AbortSignal,
    limits?: SubagentSpawnLimits,
  ): Promise<SubagentResult> {
    // ── Depth check ─────────────────────────────────────────────────
    if (currentDepth >= this.maxDepth) {
      return {
        exitCode: 1,
        summary: `Error: subagent spawn refused — max depth ${this.maxDepth} reached (current depth: ${currentDepth})`,
        events: [],
      };
    }

    const startTime = Date.now();
    const baseKey = `${parentRunId}-s${currentDepth + 1}`;
    const count = (this.spawnCounts.get(baseKey) ?? 0) + 1;
    this.spawnCounts.set(baseKey, count);
    const childRunId = count === 1 ? baseKey : `${baseKey}-${count}`;

    const effectiveTimeoutMs = clampPositiveCap(limits?.timeoutMs, this.opts.timeoutMs);
    const effectiveMaxCostUsd = clampPositiveCap(limits?.maxCostUsd, this.opts.maxCostUsd);

    const childController = new AbortController();
    let timedOut = false;
    let budgetExceeded = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    if (effectiveTimeoutMs !== undefined) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        childController.abort(new Error(`Subagent timed out after ${effectiveTimeoutMs}ms`));
      }, Math.min(effectiveTimeoutMs, MAX_TIMER_MS));
      timeoutHandle.unref?.();
    }

    // Combine runtime signal, agentLoopOptions signal, per-call signal, and local cap controller
    const signals = [
      this.opts.signal,
      this.opts.agentLoopOptions?.signal,
      signal,
      childController.signal,
    ].filter((s): s is AbortSignal => s !== undefined);
    const combinedSignal =
      signals.length > 1
        ? AbortSignal.any(signals)
        : signals[0];

    const childJournal = new JsonlJournal(this.opts.journalPath);
    const capturedEvents: Record<string, unknown>[] = [];
    let childCostUsd = 0;

    const computeChildMetrics = () => {
      let turns = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      let costUsd = 0;
      for (const ev of capturedEvents) {
        if (ev.runId !== childRunId) continue;
        if (ev.type === "turn:start") {
          turns++;
        } else if (ev.type === "usage:record") {
          if (typeof ev.inputTokens === "number" && Number.isFinite(ev.inputTokens)) {
            inputTokens += ev.inputTokens;
          }
          if (typeof ev.outputTokens === "number" && Number.isFinite(ev.outputTokens)) {
            outputTokens += ev.outputTokens;
          }
          if (typeof ev.costUsd === "number" && Number.isFinite(ev.costUsd)) {
            costUsd += ev.costUsd;
          }
        }
      }
      return {
        turns,
        durationMs: Math.max(0, Date.now() - startTime),
        inputTokens,
        outputTokens,
        costUsd,
      };
    };

    try {
      await childJournal.open();

      const rawAppend = childJournal.append.bind(childJournal);
      childJournal.append = async (event: RunEvent): Promise<void> => {
        capturedEvents.push(event as unknown as Record<string, unknown>);
        await rawAppend(event);
        if (this.opts.onEvent) {
          try {
            await this.opts.onEvent(event);
          } catch {
            // Isolate observer errors so they never crash the child
          }
        }
        if (
          effectiveMaxCostUsd !== undefined &&
          !budgetExceeded &&
          event.type === "usage:record" &&
          event.runId === childRunId &&
          typeof event.costUsd === "number" &&
          Number.isFinite(event.costUsd)
        ) {
          childCostUsd += event.costUsd;
          if (childCostUsd >= effectiveMaxCostUsd) {
            budgetExceeded = true;
            childController.abort(
              new Error(
                `Subagent exceeded maxCostUsd cap ($${childCostUsd.toFixed(6)} >= $${effectiveMaxCostUsd.toFixed(6)})`,
              ),
            );
          }
        }
      };

      // ── Build child tools ─────────────────────────────────────────
      const childToolRuntime = new ToolRuntime(
        this.opts.permissionRuntime,
        this.opts.permissionPolicy,
      );

      const copyTool = (tool: Tool) => {
        if (childToolRuntime.has(tool.name)) return;
        // Re-bind spawn_subagent with incremented depth and childRunId so
        // nested spawns enforce maxDepth and preserve the run tree.
        if (tool.name === "spawn_subagent") {
          childToolRuntime.register(
            createSubagentTool(this, childRunId, currentDepth + 1),
          );
          return;
        }
        childToolRuntime.register(tool);
      };

      if (allowedTools !== undefined) {
        for (const name of allowedTools) {
          const tool = this.opts.toolRuntime.get(name);
          if (tool) copyTool(tool);
        }
      } else {
        for (const tool of this.opts.toolRuntime.list()) {
          copyTool(tool);
        }
      }

      // ── Spawn event ───────────────────────────────────────────────
      await childJournal.append({
        type: "subagent:spawn",
        runId: parentRunId,
        childRunId,
        task,
        timestamp: Date.now(),
      });

      // ── Child AgentLoop ───────────────────────────────────────────
      const childLoop = new AgentLoop(
        this.opts.provider,
        childToolRuntime,
        childJournal,
        {
          ...this.opts.agentLoopOptions,
          maxTurns: this.opts.agentLoopOptions?.maxTurns ?? 5,
          signal: combinedSignal,
          parentRunId,
        },
      );

      // ── Run child ─────────────────────────────────────────────────
      let result;
      try {
        result = await childLoop.run(childRunId, task);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await childJournal.append({
          type: "error",
          runId: childRunId,
          message,
          errorType: "harness",
          errorCategory: "subagent_crash",
          timestamp: Date.now(),
        });
        if (!capturedEvents.some((e) => e.type === "run:end" && e.runId === childRunId)) {
          await childJournal.append({
            type: "run:end",
            runId: childRunId,
            timestamp: Date.now(),
            exitCode: 1,
          });
        }
        const metrics = computeChildMetrics();
        const crashSummary = `Subagent ${childRunId} crashed: ${message}`;
        await childJournal.append({
          type: "subagent:complete",
          runId: childRunId,
          parentRunId,
          exitCode: 1,
          summary: crashSummary,
          turns: metrics.turns,
          durationMs: metrics.durationMs,
          inputTokens: metrics.inputTokens,
          outputTokens: metrics.outputTokens,
          costUsd: metrics.costUsd,
          ...(timedOut ? { timedOut: true } : {}),
          ...(budgetExceeded ? { budgetExceeded: true } : {}),
          timestamp: Date.now(),
        });

        return {
          exitCode: 1,
          summary: crashSummary,
          events: capturedEvents,
          childRunId,
          ...metrics,
          ...(timedOut ? { timedOut: true } : {}),
          ...(budgetExceeded ? { budgetExceeded: true } : {}),
        };
      }

      // ── Build summary ─────────────────────────────────────────────
      const statusLabel = timedOut
        ? "timed out"
        : budgetExceeded
          ? "budget exceeded"
          : result.cancelled
            ? `cancelled (${result.cancelled.reason})`
            : `exitCode=${result.exitCode}`;

      const finalAssistant = [...result.messages]
        .reverse()
        .find((m) => m.role === "assistant" && m.content.trim().length > 0);

      const summary = [
        `Subagent ${childRunId} completed: ${statusLabel}`,
        result.permissionDenied ? "  - Permission was denied" : "",
        result.truncated ? "  - Output was truncated (max_tokens)" : "",
        timedOut ? `  - Exceeded timeout cap (${effectiveTimeoutMs}ms)` : "",
        budgetExceeded ? `  - Exceeded cost budget cap ($${effectiveMaxCostUsd})` : "",
        `  - Tools available: ${childToolRuntime.getToolNames().join(", ") || "none"}`,
        finalAssistant ? `  - Result: ${finalAssistant.content.trim()}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      const metrics = computeChildMetrics();

      // ── Complete event ────────────────────────────────────────────
      await childJournal.append({
        type: "subagent:complete",
        runId: childRunId,
        parentRunId,
        exitCode: result.exitCode,
        summary,
        turns: metrics.turns,
        durationMs: metrics.durationMs,
        inputTokens: metrics.inputTokens,
        outputTokens: metrics.outputTokens,
        costUsd: metrics.costUsd,
        ...(timedOut ? { timedOut: true } : {}),
        ...(budgetExceeded ? { budgetExceeded: true } : {}),
        timestamp: Date.now(),
      });

      return {
        exitCode: result.exitCode,
        summary,
        events: capturedEvents,
        childRunId,
        ...metrics,
        ...(timedOut ? { timedOut: true } : {}),
        ...(budgetExceeded ? { budgetExceeded: true } : {}),
      };
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
      await childJournal.close().catch(() => {});
    }
  }
}

// ── Tool factory ────────────────────────────────────────────────────────────

/**
 * Create a `spawn_subagent` tool that delegates to a SubagentRuntime.
 *
 * The tool's execute function captures the SubagentRuntime and the
 * parent's runId + depth so it can call spawn().
 */
export function createSubagentTool(
  subagentRuntime: SubagentRuntime,
  parentRunId: string,
  currentDepth: number,
): Tool {
  return {
    name: "spawn_subagent",
    description:
      "Spawn a subagent to handle an independent subtask. The subagent has its own turn loop and tools. Use this to delegate work.",
    riskLevel: RiskLevel.MEDIUM,
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Task description for the subagent.",
        },
        tools: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of tool names to restrict the subagent to. If omitted, inherits all parent tools.",
        },
        timeoutMs: {
          type: "number",
          description:
            "Optional timeout cap in milliseconds (clamped to never exceed runtime timeoutMs).",
        },
        maxCostUsd: {
          type: "number",
          description:
            "Optional cost budget cap in USD (clamped to never exceed runtime maxCostUsd).",
        },
      },
      required: ["task"],
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      const task = String(args.task ?? "").trim();
      if (!task) return "Error: task is required";

      const tools = Array.isArray(args.tools)
        ? (args.tools as unknown[]).filter((t): t is string => typeof t === "string")
        : undefined;

      let timeoutMs: number | undefined;
      if (args.timeoutMs !== undefined) {
        const parsed = Number(args.timeoutMs);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          return "Error: timeoutMs must be a positive number";
        }
        timeoutMs = parsed;
      }

      let maxCostUsd: number | undefined;
      if (args.maxCostUsd !== undefined) {
        const parsed = Number(args.maxCostUsd);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          return "Error: maxCostUsd must be a positive number";
        }
        maxCostUsd = parsed;
      }

      const result = await subagentRuntime.spawn(
        task,
        parentRunId,
        currentDepth,
        tools,
        signal,
        timeoutMs !== undefined || maxCostUsd !== undefined
          ? { timeoutMs, maxCostUsd }
          : undefined,
      );

      return JSON.stringify(result);
    },
  };
}
