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
}

export interface SubagentResult {
  exitCode: number;
  /** Structured summary of the subagent's work. */
  summary: string;
  /** Journal events from the child agent. */
  events: Record<string, unknown>[];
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
   */
  async spawn(
    task: string,
    parentRunId: string,
    currentDepth: number,
    allowedTools?: string[],
    signal?: AbortSignal,
  ): Promise<SubagentResult> {
    // ── Depth check ─────────────────────────────────────────────────
    if (currentDepth >= this.maxDepth) {
      return {
        exitCode: 1,
        summary: `Error: subagent spawn refused — max depth ${this.maxDepth} reached (current depth: ${currentDepth})`,
        events: [],
      };
    }

    const baseKey = `${parentRunId}-s${currentDepth + 1}`;
    const count = (this.spawnCounts.get(baseKey) ?? 0) + 1;
    this.spawnCounts.set(baseKey, count);
    const childRunId = count === 1 ? baseKey : `${baseKey}-${count}`;

    // Combine runtime signal and per-call signal when both exist
    const combinedSignal =
      this.opts.signal && signal
        ? AbortSignal.any([this.opts.signal, signal])
        : (signal ?? this.opts.signal);

    const childJournal = new JsonlJournal(this.opts.journalPath);
    const capturedEvents: Record<string, unknown>[] = [];

    try {
      await childJournal.open();

      const rawAppend = childJournal.append.bind(childJournal);
      childJournal.append = async (event: RunEvent): Promise<void> => {
        capturedEvents.push(event as unknown as Record<string, unknown>);
        await rawAppend(event);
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
          maxTurns: this.opts.agentLoopOptions?.maxTurns ?? 5,
          signal: combinedSignal,
          maxDurationMs: this.opts.agentLoopOptions?.maxDurationMs,
          retryPolicy: this.opts.agentLoopOptions?.retryPolicy,
          tokenBudget: this.opts.agentLoopOptions?.tokenBudget,
          contextBuilder: this.opts.agentLoopOptions?.contextBuilder,
          compaction: this.opts.agentLoopOptions?.compaction,
          hookRuntime: this.opts.agentLoopOptions?.hookRuntime,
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
        const crashSummary = `Subagent ${childRunId} crashed: ${message}`;
        await childJournal.append({
          type: "subagent:complete",
          runId: childRunId,
          parentRunId,
          exitCode: 1,
          summary: crashSummary,
          timestamp: Date.now(),
        });

        return {
          exitCode: 1,
          summary: crashSummary,
          events: capturedEvents,
        };
      }

      // ── Build summary ─────────────────────────────────────────────
      const statusLabel = result.cancelled
        ? `cancelled (${result.cancelled.reason})`
        : `exitCode=${result.exitCode}`;

      const finalAssistant = [...result.messages]
        .reverse()
        .find((m) => m.role === "assistant" && m.content.trim().length > 0);

      const summary = [
        `Subagent ${childRunId} completed: ${statusLabel}`,
        result.permissionDenied ? "  - Permission was denied" : "",
        `  - Tools available: ${childToolRuntime.getToolNames().join(", ") || "none"}`,
        finalAssistant ? `  - Result: ${finalAssistant.content.trim()}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      // ── Complete event ────────────────────────────────────────────
      await childJournal.append({
        type: "subagent:complete",
        runId: childRunId,
        parentRunId,
        exitCode: result.exitCode,
        summary,
        timestamp: Date.now(),
      });

      return {
        exitCode: result.exitCode,
        summary,
        events: capturedEvents,
      };
    } finally {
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
      },
      required: ["task"],
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      const task = String(args.task ?? "");
      if (!task) return "Error: task is required";

      const tools = Array.isArray(args.tools)
        ? (args.tools as string[])
        : undefined;

      const result = await subagentRuntime.spawn(
        task,
        parentRunId,
        currentDepth,
        tools,
        signal,
      );

      return JSON.stringify(result);
    },
  };
}
