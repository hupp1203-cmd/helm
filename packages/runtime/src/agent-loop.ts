import {
  type Provider,
  type Message,
  type JsonlJournal,
  type TokenBudget,
  type StreamingBus,
  type TokenUsageSummary,
  RiskLevel,
  classifyAgentError,
  isContextLengthError,
} from "@helm/core";
import { type ToolRuntime } from "./tool-runtime.js";
import {
  type RetryPolicy,
  computeDelay,
  delayWithAbort,
} from "./retry.js";
import { ContextBuilder, toToolDefs } from "./context-builder.js";
import { CharTokenCounter } from "./token-counter.js";
import { type Compaction, pruneToolOutputs } from "./compaction.js";

/** Minimal hook runtime interface (avoids hard dependency on @helm/hooks). */
export interface HookRuntimeLike {
  execute(
    event: string,
    context: {
      toolName?: string;
      toolInput?: Record<string, unknown>;
      toolOutput?: string;
      error?: string;
      turnIndex?: number;
    },
    signal?: AbortSignal,
  ): Promise<{
    decision: string;
    reason?: string;
    modifiedInput?: Record<string, unknown>;
    systemMessages: string[];
    results: Array<{
      decision: string;
      reason?: string;
      error?: string;
      timedOut?: boolean;
      durationMs: number;
    }>;
  } | null>;
}

export interface AgentLoopOptions {
  maxTurns: number;
  /** Optional external AbortSignal — caller can cancel a run mid-flight. */
  signal?: AbortSignal;
  /** Optional wall-clock cap in ms — fires an internal abort when exceeded. */
  maxDurationMs?: number;
  /**
   * Retry policy for provider call failures. If omitted, the provider is
   * called at most once per turn (no retries). Pass DEFAULT_RETRY_POLICY
   * for a reasonable starting point (3 attempts, exponential+jitter backoff).
   */
  retryPolicy?: RetryPolicy;
  /**
   * Token budget for this run. When set, AgentLoop checks before each
   * provider call that the estimated context tokens fit within the
   * budget. Exhaustion stops the run with a harness error.
   */
  tokenBudget?: TokenBudget;
  /**
   * How tokenBudget is enforced across turns:
   * - `"cumulative"` (default): accumulates estimated context tokens across all turns.
   * - `"context-window"`: checks each turn's current context window size against
   *   `budget.maxTokens` and updates `budget.setUsed(window.estimatedTokens)`.
   */
  budgetMode?: "cumulative" | "context-window";
  /**
   * Context builder used to estimate token counts for budget checks.
   * Defaults to a CharTokenCounter with 4 chars/token if omitted.
   */
  contextBuilder?: ContextBuilder;
  /**
   * Compaction module for compressing message history when the token
   * budget reaches its warning threshold. When omitted, no compaction
   * is attempted (backward-compatible).
   */
  compaction?: Compaction;
  /**
   * Maximum number of compactions allowed per run (default: 1).
   * Increase (e.g. 5 or Infinity) for very long runs.
   */
  maxCompactionsPerRun?: number;
  /**
   * Maximum number of automatic context-overflow recovery compactions per run
   * when a provider rejects a request with a context-length error (default: 2).
   */
  maxOverflowRecoveries?: number;
  /**
   * Parent runId for subagents. Top-level runs leave this undefined.
   * When set, the run:start event includes it for run tree reconstruction.
   */
  parentRunId?: string | null;
  /**
   * Hook runtime for lifecycle hooks (pre:tool, post:tool, turn:start, turn:end, error).
   * When omitted, no hooks are executed (backward-compatible).
   */
  hookRuntime?: HookRuntimeLike;
  /** Optional StreamingBus for emitting turn lifecycle events. */
  streamingBus?: StreamingBus;
  /**
   * When true, execute multiple RiskLevel.LOW tool calls within the same turn
   * concurrently via Promise.all and commit results in original order.
   */
  parallelReadOnlyTools?: boolean;
  /**
   * Maximum character length for a single tool output committed to the journal
   * and message history (default: 64_000; pass Infinity to disable).
   */
  maxToolOutputChars?: number;
  /**
   * Optional resolver invoked right before emitting a `usage:record` event so
   * AgentLoop can emit one authoritative `usage:record` per turn with provider,
   * model, and incremental per-turn costUsd.
   */
  resolveUsageMeta?: (
    usage: TokenUsageSummary,
  ) => { provider?: string; model?: string; costUsd?: number } | undefined;
  /** Optional callback fired after each successful provider call. */
  onProviderResponse?: (info: {
    turnIndex: number;
    message: MessageRecord;
    durationMs: number;
  }) => void;
  /** Optional callback fired right before a tool begins executing. */
  onToolStart?: (info: {
    turnIndex: number;
    toolName: string;
    args: Record<string, unknown>;
    toolCallId: string;
  }) => void | Promise<void>;
  /**
   * When true, restricts tool execution to read-only tools (`RiskLevel.LOW`).
   * Any tool whose `riskLevel !== RiskLevel.LOW` is blocked before execution,
   * returning an error and journaling `permission:denied` with reason `"plan mode"`.
   */
  planMode?: boolean;
  /** Optional callback fired right after a tool finishes executing. */
  onToolComplete?: (info: {
    turnIndex: number;
    toolName: string;
    args: Record<string, unknown>;
    output: string;
    durationMs: number;
    isError: boolean;
    toolCallId: string;
  }) => void | Promise<void>;
}

export interface AgentLoopResult {
  exitCode: number;
  cancelled?: { reason: "external" | "timeout" };
  /** True if any permission was denied during the run. */
  permissionDenied: boolean;
  /** True if loop stopped because maxTurns was exhausted. */
  maxTurnsReached?: boolean;
  /** True if the assistant response was truncated (finishReason === "length"). */
  truncated?: boolean;
  /** Final message list from the run (for multi-turn continuation). */
  messages: MessageRecord[];
}

/** Serializable message shape used in AgentLoopResult. */
export interface MessageRecord {
  role: string;
  content: string;
  toolCalls?: unknown;
  toolCallId?: string;
  reasoningContent?: string;
  thinkingSignature?: string;
  usage?: TokenUsageSummary;
  finishReason?: string;
}

const EXIT_OK = 0;
const EXIT_CANCELLED = 130; // SIGINT convention
const EXIT_ERROR = 1;
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 64_000;

function truncateToolOutput(output: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0 || output.length <= maxChars) {
    return output;
  }
  const omitted = output.length - maxChars;
  return `${output.slice(0, maxChars)}\n\n[Tool output truncated: showing first ${maxChars} of ${output.length} chars (${omitted} chars omitted)]`;
}

interface ToolCallItem {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export class AgentLoop {
  private planModeOverride?: boolean;

  constructor(
    private provider: Provider,
    private toolRuntime: ToolRuntime,
    private journal: JsonlJournal,
    private options: AgentLoopOptions = { maxTurns: 10 },
  ) {}

  setPlanMode(enabled: boolean): void {
    this.planModeOverride = enabled;
  }

  isPlanMode(): boolean {
    return this.planModeOverride ?? (this.options.planMode === true);
  }

  async run(
    runId: string,
    userMessage: string,
    continueFrom?: MessageRecord[],
  ): Promise<AgentLoopResult> {
    const messages: MessageRecord[] = continueFrom
      ? [...continueFrom, { role: "user", content: userMessage }]
      : [{ role: "user", content: userMessage }];

    // Combine external signal + timeout into a single internal controller.
    const controller = new AbortController();
    let cancelReason: "external" | "timeout" | null = null;
    const setCancelReason = (reason: "external" | "timeout") => {
      if (cancelReason === null) {
        cancelReason = reason;
      }
    };

    const externalSignal = this.options.signal;
    const onExternalAbort = () => {
      setCancelReason("external");
      controller.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        setCancelReason("external");
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, {
          once: true,
        });
      }
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    if (this.options.maxDurationMs !== undefined && !controller.signal.aborted) {
      if (this.options.maxDurationMs <= 0) {
        setCancelReason("timeout");
        controller.abort();
      } else {
        timeoutHandle = setTimeout(() => {
          setCancelReason("timeout");
          controller.abort();
        }, this.options.maxDurationMs);
      }
    }

    const cleanup = () => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    };

    const isAborted = () => controller.signal.aborted;
    const retryPolicy = this.options.retryPolicy;
    const maxAttempts = retryPolicy ? retryPolicy.maxAttempts : 1;
    const fallbackContextBuilder = this.options.tokenBudget
      ? (this.options.contextBuilder ?? new ContextBuilder(new CharTokenCounter()))
      : null;

    const journalHookResults = async (
      hookEvent: string,
      turnIndex: number,
      results: Array<{
        decision: string;
        reason?: string;
        error?: string;
        timedOut?: boolean;
        durationMs: number;
      }>,
      toolName?: string,
    ) => {
      for (const hr of results) {
        if (hr.timedOut) {
          await this.journal.append({
            type: "hook:execute",
            runId,
            turnIndex,
            hookEvent,
            ...(toolName ? { toolName } : {}),
            status: "timeout",
            durationMs: hr.durationMs,
            timestamp: Date.now(),
          });
        } else if (hr.error) {
          await this.journal.append({
            type: "hook:error",
            runId,
            turnIndex,
            hookEvent,
            ...(toolName ? { toolName } : {}),
            error: hr.error,
            durationMs: hr.durationMs,
            timestamp: Date.now(),
          });
        } else {
          await this.journal.append({
            type: "hook:execute",
            runId,
            turnIndex,
            hookEvent,
            ...(toolName ? { toolName } : {}),
            status: "success",
            durationMs: hr.durationMs,
            timestamp: Date.now(),
          });
        }
      }
    };

    const runLifecycleHook = async (
      event: string,
      context: {
        toolName?: string;
        toolInput?: Record<string, unknown>;
        toolOutput?: string;
        error?: string;
        turnIndex?: number;
      },
      turnIndex: number,
    ) => {
      if (!this.options.hookRuntime) return null;
      try {
        return await this.options.hookRuntime.execute(
          event,
          context,
          controller.signal,
        );
      } catch (err) {
        await this.journal
          .append({
            type: "hook:error",
            runId,
            turnIndex,
            hookEvent: event,
            ...(context.toolName ? { toolName: context.toolName } : {}),
            error: err instanceof Error ? err.message : String(err),
            durationMs: 0,
            timestamp: Date.now(),
          })
          .catch(() => {});
        return null;
      }
    };

    let exitCode = EXIT_OK;
    let permissionDenied = false;
    let maxTurnsReached = false;
    let truncated = false;
    let cancelled: { reason: "external" | "timeout" } | undefined;
    let runEndEmitted = false;
    let runStarted = false;

    const emitRunEnd = async () => {
      if (!runStarted || runEndEmitted) return;
      runEndEmitted = true;
      await this.journal.append({
        type: "run:end",
        runId,
        timestamp: Date.now(),
        exitCode,
        ...(truncated ? { truncated: true } : {}),
      });
    };

    try {
      await this.journal.append({
        type: "run:start",
        runId,
        parentRunId: this.options.parentRunId ?? null,
        timestamp: Date.now(),
      });
      runStarted = true;

      // Pre-loop cancellation check (e.g., signal already aborted or maxDurationMs <= 0).
      if (isAborted()) {
        const reason = cancelReason ?? "external";
        await this.journal.append({
          type: "run:cancelled",
          runId,
          reason,
          timestamp: Date.now(),
        });
        exitCode = EXIT_CANCELLED;
        cancelled = { reason };
        await emitRunEnd();
        return {
          exitCode,
          cancelled,
          permissionDenied: false,
          messages: [...messages],
        };
      }

      let finishedNormally = false;
      let compactionCount = 0;
      let overflowRecoveries = 0;
      const maxOverflowRecoveries = this.options.maxOverflowRecoveries ?? 2;
      const budgetMode = this.options.budgetMode ?? "cumulative";
      const maxToolOutputChars =
        this.options.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;

      for (
        let turnIndex = 0;
        turnIndex < this.options.maxTurns;
        turnIndex++
      ) {
        if (isAborted()) break;

        await this.journal.append({
          type: "turn:start",
          runId,
          turnIndex,
          timestamp: Date.now(),
        });
        this.options.streamingBus?.emit({ type: "turn_start", turnIndex });
        const startHook = await runLifecycleHook("turn:start", { turnIndex }, turnIndex);
        if (startHook) {
          await journalHookResults("turn:start", turnIndex, startHook.results);
        }

        let turnFinishReason: string | undefined;
        let turnTruncated = false;

        const finishTurn = async () => {
          const endHook = await runLifecycleHook("turn:end", { turnIndex }, turnIndex);
          if (endHook) {
            await journalHookResults("turn:end", turnIndex, endHook.results);
          }
          this.options.streamingBus?.emit({ type: "turn_end", turnIndex });
          await this.journal.append({
            type: "turn:end",
            runId,
            turnIndex,
            ...(turnFinishReason !== undefined ? { finishReason: turnFinishReason } : {}),
            ...(turnTruncated ? { truncated: true } : {}),
            timestamp: Date.now(),
          });
        };

        try {
          // ── Token budget & compaction check ─────────────────────────────
          if (this.options.tokenBudget && fallbackContextBuilder) {
            const toolDefs = toToolDefs(this.toolRuntime.list());
            const budget = this.options.tokenBudget;
            let window = fallbackContextBuilder.build({
              messages: messages as Parameters<ContextBuilder["build"]>[0]["messages"],
              toolDefs,
            });

            const maxCompactions = this.options.maxCompactionsPerRun ?? 1;
            const shouldCompact =
              this.options.compaction !== undefined &&
              compactionCount < maxCompactions &&
              (budgetMode === "context-window"
                ? window.estimatedTokens >= budget.maxTokens * budget.warnThreshold ||
                  window.estimatedTokens > budget.maxTokens
                : budget.isWarning() ||
                  window.estimatedTokens > budget.remainingTokens ||
                  (compactionCount === 0 &&
                    window.estimatedTokens >= budget.maxTokens * budget.warnThreshold));

            if (shouldCompact && this.options.compaction) {
              let compactResult;
              try {
                compactResult = await this.options.compaction.compact(
                  messages as Parameters<Compaction["compact"]>[0],
                  this.toolRuntime.list(),
                  controller.signal,
                );
              } catch (err) {
                if (isAborted() || (err instanceof Error && err.name === "AbortError")) {
                  break;
                }
                throw err;
              }

              if (isAborted()) break;

              if (compactResult.didCompact) {
                messages.length = 0;
                messages.push(...(compactResult.messages as typeof messages));
                compactionCount++;

                await this.journal.append({
                  type: "compaction",
                  runId,
                  turnIndex,
                  strategy: compactResult.strategyUsed ?? this.options.compaction.strategy,
                  reason: "budget_warning",
                  messageCountBefore: compactResult.messageCountBefore,
                  messageCountAfter: compactResult.messageCountAfter,
                  tokensEstimatedBefore: compactResult.tokensEstimatedBefore,
                  tokensEstimatedAfter: compactResult.tokensEstimatedAfter,
                  summaryText: compactResult.summaryText,
                  timestamp: Date.now(),
                });

                if (budgetMode !== "context-window") {
                  budget.reset();
                }
                window = fallbackContextBuilder.build({
                  messages: messages as Parameters<ContextBuilder["build"]>[0]["messages"],
                  toolDefs,
                });
              }
            }

            if (budgetMode === "context-window") {
              budget.setUsed(window.estimatedTokens);
              if (window.estimatedTokens > budget.maxTokens) {
                await this.journal.append({
                  type: "error",
                  runId,
                  message: `Token budget exhausted: ${window.estimatedTokens} tokens in context window exceeds max ${budget.maxTokens}`,
                  errorType: "harness",
                  errorCategory: "budget_exhausted",
                  timestamp: Date.now(),
                });
                exitCode = EXIT_ERROR;
                break;
              }
            } else {
              if (window.estimatedTokens > budget.remainingTokens) {
                await this.journal.append({
                  type: "error",
                  runId,
                  message: `Token budget exhausted: ${window.estimatedTokens} tokens needed, ${budget.remainingTokens} remaining of ${budget.maxTokens}`,
                  errorType: "harness",
                  errorCategory: "budget_exhausted",
                  timestamp: Date.now(),
                });
                exitCode = EXIT_ERROR;
                break;
              }
              budget.consume(window.estimatedTokens);
            }
          }

          // ── Provider call with retry ──────────────────────────────────
          this.provider.setTools?.(toToolDefs(this.toolRuntime.list()));

          let response: Awaited<ReturnType<Provider["send"]>> | null = null;
          let providerSucceeded = false;
          let overflowRecoveredThisTurn = false;
          const providerStartMs = Date.now();

          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            if (isAborted()) break;

            try {
              response = await this.provider.send(
                messages as Parameters<Provider["send"]>[0],
                controller.signal,
              );
              providerSucceeded = true;
              break;
            } catch (err) {
              if (isAborted()) break;

              const agentError = classifyAgentError(err);

              await this.journal.append({
                type: "error",
                runId,
                message: agentError.message,
                errorType: agentError.type,
                errorCategory: agentError.category,
                timestamp: Date.now(),
              });
              await runLifecycleHook(
                "error",
                { error: agentError.message, turnIndex },
                turnIndex,
              );

              // Context-overflow auto-recovery: compact (or prune tool outputs as fallback)
              // and re-run provider.send ONCE without burning a network retry slot.
              if (
                isContextLengthError(err) &&
                !overflowRecoveredThisTurn &&
                overflowRecoveries < maxOverflowRecoveries &&
                this.options.compaction !== undefined
              ) {
                const tools = this.toolRuntime.list();
                const toolDefs = toToolDefs(tools);
                const estimator =
                  fallbackContextBuilder ??
                  this.options.contextBuilder ??
                  new ContextBuilder(new CharTokenCounter());
                const tokensBefore = estimator.build({
                  messages: messages as Message[],
                  toolDefs,
                }).estimatedTokens;

                let recoveredMsgs: Message[] = messages as Message[];
                let tokensAfter = tokensBefore;
                let strategyUsed: "summarize" | "truncate" = this.options.compaction.strategy;
                let summaryText: string | undefined;
                let didShrinkFromCompact = false;

                try {
                  const compactResult = await this.options.compaction.compact(
                    messages as Message[],
                    tools,
                    controller.signal,
                  );
                  if (compactResult.didCompact) {
                    recoveredMsgs = compactResult.messages;
                    tokensAfter = compactResult.tokensEstimatedAfter;
                    strategyUsed = compactResult.strategyUsed ?? this.options.compaction.strategy;
                    summaryText = compactResult.summaryText;
                    didShrinkFromCompact = true;
                  }
                } catch (compactErr) {
                  if (
                    isAborted() ||
                    (compactErr instanceof Error && compactErr.name === "AbortError")
                  ) {
                    break;
                  }
                  // Fall through to pruneToolOutputs fallback below
                }

                if (isAborted()) break;

                if (!didShrinkFromCompact) {
                  const pruned = pruneToolOutputs(messages as Message[], {
                    keepRecentTurns: 1,
                    maxToolOutputChars: 500,
                  });
                  recoveredMsgs = pruned.messages;
                  tokensAfter = estimator.build({
                    messages: recoveredMsgs,
                    toolDefs,
                  }).estimatedTokens;
                  strategyUsed = "truncate";
                  if (pruned.prunedCount > 0) {
                    summaryText = `Pruned ${pruned.prunedCount} tool output(s) after context overflow (saved ${pruned.charsSaved} chars)`;
                  }
                }

                if (recoveredMsgs.length < messages.length || tokensAfter < tokensBefore) {
                  const msgCountBefore = messages.length;
                  messages.length = 0;
                  messages.push(...(recoveredMsgs as typeof messages));
                  overflowRecoveredThisTurn = true;
                  overflowRecoveries++;

                  if (this.options.tokenBudget) {
                    if (budgetMode === "context-window") {
                      this.options.tokenBudget.setUsed(tokensAfter);
                    } else {
                      this.options.tokenBudget.reset();
                    }
                  }

                  await this.journal.append({
                    type: "compaction",
                    runId,
                    turnIndex,
                    strategy: strategyUsed,
                    reason: "context_overflow",
                    messageCountBefore: msgCountBefore,
                    messageCountAfter: messages.length,
                    tokensEstimatedBefore: tokensBefore,
                    tokensEstimatedAfter: tokensAfter,
                    ...(summaryText !== undefined ? { summaryText } : {}),
                    timestamp: Date.now(),
                  });

                  await this.journal.append({
                    type: "retry",
                    runId,
                    turnIndex,
                    phase: "attempt",
                    attemptNumber: attempt,
                    maxAttempts,
                    errorMessage: agentError.message,
                    delayMs: 0,
                    timestamp: Date.now(),
                  });

                  this.provider.setTools?.(toolDefs);
                  // Preserve current network retry slot (works even when maxAttempts === 1)
                  attempt--;
                  continue;
                }
              }

              if (
                retryPolicy &&
                retryPolicy.shouldRetry(agentError) &&
                attempt < maxAttempts
              ) {
                const delayMs = computeDelay(retryPolicy, attempt + 1);

                await this.journal.append({
                  type: "retry",
                  runId,
                  turnIndex,
                  phase: "attempt",
                  attemptNumber: attempt + 1,
                  maxAttempts,
                  errorMessage: agentError.message,
                  delayMs,
                  timestamp: Date.now(),
                });

                try {
                  await delayWithAbort(delayMs, controller.signal);
                } catch {
                  break;
                }
                continue;
              }

              // Emit exhausted only when retries were actually eligible and consumed
              if (
                retryPolicy &&
                retryPolicy.shouldRetry(agentError) &&
                maxAttempts > 1 &&
                attempt >= maxAttempts
              ) {
                await this.journal.append({
                  type: "retry",
                  runId,
                  turnIndex,
                  phase: "exhausted",
                  attemptNumber: attempt,
                  maxAttempts,
                  errorMessage: agentError.message,
                  delayMs: 0,
                  timestamp: Date.now(),
                });
              }

              exitCode = EXIT_ERROR;
              break;
            }
          }

          if (!providerSucceeded || !response || isAborted()) {
            if (!isAborted() && !providerSucceeded && exitCode === EXIT_OK) {
              exitCode = EXIT_ERROR;
            }
            break;
          }

          const providerDurationMs = Date.now() - providerStartMs;
          const res = response as MessageRecord;
          messages.push(res);

          if (res.role === "assistant" && typeof res.finishReason === "string") {
            turnFinishReason = res.finishReason;
            if (res.finishReason === "length") {
              turnTruncated = true;
            }
          }

          if (res.role === "assistant" && res.usage) {
            let usageMeta:
              | { provider?: string; model?: string; costUsd?: number }
              | undefined;
            try {
              usageMeta = this.options.resolveUsageMeta?.(res.usage);
            } catch {
              // Isolate usage metadata resolver errors so a turn never fails after receiving a response
            }
            await this.journal.append({
              type: "usage:record",
              runId,
              turnIndex,
              ...(usageMeta?.provider !== undefined ? { provider: usageMeta.provider } : {}),
              ...(usageMeta?.model !== undefined ? { model: usageMeta.model } : {}),
              inputTokens: res.usage.inputTokens,
              outputTokens: res.usage.outputTokens,
              ...(res.usage.cachedTokens !== undefined
                ? { cachedTokens: res.usage.cachedTokens }
                : {}),
              ...(res.usage.reasoningTokens !== undefined
                ? { reasoningTokens: res.usage.reasoningTokens }
                : {}),
              ...(usageMeta?.costUsd !== undefined && Number.isFinite(usageMeta.costUsd)
                ? { costUsd: usageMeta.costUsd }
                : {}),
              timestamp: Date.now(),
            });
          }

          this.options.onProviderResponse?.({
            turnIndex,
            message: res,
            durationMs: providerDurationMs,
          });

          const toolCalls =
            res.role === "assistant" && Array.isArray(res.toolCalls)
              ? (res.toolCalls as ToolCallItem[])
              : [];

          if (toolCalls.length > 0) {
            // Emit any text the model produced before its tool calls.
            if (typeof res.content === "string" && res.content.trim()) {
              await this.journal.append({
                type: "assistant:text",
                runId,
                turnIndex,
                content: res.content.trim(),
                timestamp: Date.now(),
              });
            }

            const prepareCall = async (tc: ToolCallItem): Promise<{
              tc: ToolCallItem;
              currentArgs: Record<string, unknown>;
              skipExec: boolean;
              output?: string;
              preSystemMessages: string[];
              aborted?: boolean;
            }> => {
              let currentArgs: Record<string, unknown> =
                tc.args && typeof tc.args === "object" ? tc.args : {};
              const preSystemMessages: string[] = [];

              // Guard against malformed/truncated JSON arguments set by providers.
              // Skip pre:tool hooks, permission prompts, and execution so the model
              // gets an actionable error message and can self-recover on the next turn.
              if (
                typeof currentArgs.__parseError === "string" &&
                currentArgs.__parseError.length > 0
              ) {
                await this.journal.append({
                  type: "tool:call",
                  runId,
                  turnIndex,
                  toolName: tc.name,
                  toolCallId: tc.id,
                  args: currentArgs,
                  timestamp: Date.now(),
                });
                return {
                  tc,
                  currentArgs,
                  skipExec: true,
                  output: `Error: invalid tool arguments for "${tc.name}": ${currentArgs.__parseError} (arguments may have been truncated; try splitting into smaller calls)`,
                  preSystemMessages,
                };
              }

              // ── pre:tool hook (runs BEFORE journaling tool:call so modified args are logged) ──
              const hookResult = await runLifecycleHook(
                "pre:tool",
                {
                  toolName: tc.name,
                  toolInput: currentArgs,
                  turnIndex,
                },
                turnIndex,
              );

              if (isAborted()) {
                return { tc, currentArgs, skipExec: true, preSystemMessages, aborted: true };
              }

              if (hookResult) {
                await journalHookResults("pre:tool", turnIndex, hookResult.results, tc.name);

                if (hookResult.systemMessages.length > 0) {
                  preSystemMessages.push(...hookResult.systemMessages);
                }

                if (hookResult.decision === "modify" && hookResult.modifiedInput) {
                  currentArgs = hookResult.modifiedInput;
                }

                await this.journal.append({
                  type: "tool:call",
                  runId,
                  turnIndex,
                  toolName: tc.name,
                  toolCallId: tc.id,
                  args: currentArgs,
                  timestamp: Date.now(),
                });

                if (hookResult.decision === "deny") {
                  await this.journal.append({
                    type: "hook:deny",
                    runId,
                    turnIndex,
                    hookEvent: "pre:tool",
                    toolName: tc.name,
                    reason: hookResult.reason ?? "Hook denied",
                    timestamp: Date.now(),
                  });
                  const denyOutput = `Error: hook denied — ${hookResult.reason ?? "blocked by pre:tool hook"}`;
                  return { tc, currentArgs, skipExec: true, output: denyOutput, preSystemMessages };
                }
              } else {
                await this.journal.append({
                  type: "tool:call",
                  runId,
                  turnIndex,
                  toolName: tc.name,
                  toolCallId: tc.id,
                  args: currentArgs,
                  timestamp: Date.now(),
                });
              }

              // Check existence BEFORE permission check so unknown tools don't
              // trigger misleading permission:denied/allowed events.
              if (!this.toolRuntime.has(tc.name)) {
                return {
                  tc,
                  currentArgs,
                  skipExec: true,
                  output: `Error: unknown tool "${tc.name}"`,
                  preSystemMessages,
                };
              }

              // Plan mode: block any non-read-only tool (riskLevel !== RiskLevel.LOW)
              if (this.isPlanMode()) {
                const tool = this.toolRuntime.get(tc.name);
                if (tool?.riskLevel !== RiskLevel.LOW) {
                  permissionDenied = true;
                  await this.journal.append({
                    type: "permission:denied",
                    runId,
                    turnIndex,
                    toolName: tc.name,
                    reason: "plan mode",
                    timestamp: Date.now(),
                  });
                  return {
                    tc,
                    currentArgs,
                    skipExec: true,
                    output:
                      "Error: blocked by plan mode — read-only tools only while plan mode is active",
                    preSystemMessages,
                  };
                }
              }

              // Permission check (with optional interactive approval)
              let permDecision = this.toolRuntime.checkPermission(
                tc.name,
                currentArgs,
              );
              if (permDecision && !permDecision.allowed && this.toolRuntime.hasApprovalHandler()) {
                permDecision = await this.toolRuntime.requestApproval(
                  tc.name,
                  currentArgs,
                  permDecision,
                );
              }

              if (permDecision) {
                if (permDecision.allowed) {
                  await this.journal.append({
                    type: "permission:allowed",
                    runId,
                    turnIndex,
                    toolName: tc.name,
                    timestamp: Date.now(),
                  });
                } else {
                  permissionDenied = true;
                  await this.journal.append({
                    type: "permission:denied",
                    runId,
                    turnIndex,
                    toolName: tc.name,
                    reason: permDecision.reason ?? "unknown",
                    timestamp: Date.now(),
                  });
                  return {
                    tc,
                    currentArgs,
                    skipExec: true,
                    output: `Error: permission denied — ${permDecision.reason}`,
                    preSystemMessages,
                  };
                }
              }

              return { tc, currentArgs, skipExec: false, preSystemMessages };
            };

            const finalizeCall = async (
              tc: ToolCallItem,
              currentArgs: Record<string, unknown>,
              rawOutput: string,
              preSystemMessages: string[],
              durationMs: number,
              runPostHook: boolean,
            ) => {
              let output = truncateToolOutput(rawOutput, maxToolOutputChars);

              if (runPostHook) {
                const postHook = await runLifecycleHook(
                  "post:tool",
                  {
                    toolName: tc.name,
                    toolInput: currentArgs,
                    toolOutput: rawOutput,
                    turnIndex,
                  },
                  turnIndex,
                );
                if (preSystemMessages.length > 0) {
                  output += "\n\n" + preSystemMessages.join("\n");
                }
                if (postHook) {
                  await journalHookResults("post:tool", turnIndex, postHook.results, tc.name);
                  if (postHook.systemMessages.length > 0) {
                    output += "\n\n" + postHook.systemMessages.join("\n");
                  }
                }
              }

              await this.journal.append({
                type: "tool:result",
                runId,
                turnIndex,
                toolName: tc.name,
                toolCallId: tc.id,
                output,
                timestamp: Date.now(),
              });

              await this.options.onToolComplete?.({
                turnIndex,
                toolName: tc.name,
                args: currentArgs,
                output,
                durationMs,
                isError: output.startsWith("Error:"),
                toolCallId: tc.id,
              });

              messages.push({
                role: "tool",
                content: output,
                toolCallId: tc.id,
              });
            };

            const allReadOnly =
              this.options.parallelReadOnlyTools === true &&
              toolCalls.length > 1 &&
              toolCalls.every((tc) => {
                const tool = this.toolRuntime.get(tc.name);
                return tool?.riskLevel === RiskLevel.LOW;
              });

            let breakOuter = false;

            if (allReadOnly) {
              const prepared = [];
              for (const tc of toolCalls) {
                if (isAborted()) {
                  breakOuter = true;
                  break;
                }
                const p = await prepareCall(tc);
                if (p.aborted) {
                  breakOuter = true;
                  break;
                }
                prepared.push(p);
              }

              if (breakOuter) {
                // Ensure every toolCallId has a matching tool result in original order.
                for (const tc of toolCalls) {
                  messages.push({
                    role: "tool",
                    content: "Error: cancelled",
                    toolCallId: tc.id,
                  });
                }
              } else {
                const execResults = await Promise.all(
                  prepared.map(async (p) => {
                    if (p.skipExec) {
                      return { p, output: p.output ?? "", durationMs: 0, aborted: false };
                    }
                    const startMs = Date.now();
                    await this.options.onToolStart?.({
                      turnIndex,
                      toolName: p.tc.name,
                      args: p.currentArgs,
                      toolCallId: p.tc.id,
                    });
                    try {
                      const bus = this.options.streamingBus;
                      const out = await this.toolRuntime.execute(
                        p.tc.name,
                        p.currentArgs,
                        controller.signal,
                        {
                          skipPermissionCheck: true,
                          ...(bus
                            ? {
                                onOutput: ({ stream, text }) => {
                                  bus.emit({
                                    type: "tool_output_delta",
                                    toolCallId: p.tc.id,
                                    toolName: p.tc.name,
                                    stream,
                                    text,
                                  });
                                },
                              }
                            : {}),
                        },
                      );
                      return {
                        p,
                        output: out,
                        durationMs: Date.now() - startMs,
                        aborted: isAborted(),
                      };
                    } catch (err) {
                      return {
                        p,
                        output:
                          err instanceof Error ? `Error: ${err.message}` : `Error: ${String(err)}`,
                        durationMs: Date.now() - startMs,
                        aborted: isAborted(),
                      };
                    }
                  }),
                );

                for (const item of execResults) {
                  if (item.aborted || breakOuter || isAborted()) {
                    breakOuter = true;
                    messages.push({
                      role: "tool",
                      content: "Error: cancelled",
                      toolCallId: item.p.tc.id,
                    });
                    continue;
                  }
                  await finalizeCall(
                    item.p.tc,
                    item.p.currentArgs,
                    item.output,
                    item.p.preSystemMessages,
                    item.durationMs,
                    !item.p.skipExec,
                  );
                }
              }
            } else {
              for (let i = 0; i < toolCalls.length; i++) {
                const tc = toolCalls[i]!;
                if (isAborted()) {
                  breakOuter = true;
                  for (let j = i; j < toolCalls.length; j++) {
                    messages.push({
                      role: "tool",
                      content: "Error: cancelled",
                      toolCallId: toolCalls[j]!.id,
                    });
                  }
                  break;
                }

                const prepared = await prepareCall(tc);
                if (prepared.aborted) {
                  breakOuter = true;
                  for (let j = i; j < toolCalls.length; j++) {
                    messages.push({
                      role: "tool",
                      content: "Error: cancelled",
                      toolCallId: toolCalls[j]!.id,
                    });
                  }
                  break;
                }

                if (prepared.skipExec) {
                  await finalizeCall(
                    tc,
                    prepared.currentArgs,
                    prepared.output ?? "",
                    prepared.preSystemMessages,
                    0,
                    false,
                  );
                  continue;
                }

                const toolStartMs = Date.now();
                await this.options.onToolStart?.({
                  turnIndex,
                  toolName: tc.name,
                  args: prepared.currentArgs,
                  toolCallId: tc.id,
                });

                let output: string;
                try {
                  const bus = this.options.streamingBus;
                  output = await this.toolRuntime.execute(
                    tc.name,
                    prepared.currentArgs,
                    controller.signal,
                    {
                      skipPermissionCheck: true,
                      ...(bus
                        ? {
                            onOutput: ({ stream, text }) => {
                              bus.emit({
                                type: "tool_output_delta",
                                toolCallId: tc.id,
                                toolName: tc.name,
                                stream,
                                text,
                              });
                            },
                          }
                        : {}),
                    },
                  );
                } catch (err) {
                  if (isAborted()) {
                    breakOuter = true;
                    for (let j = i; j < toolCalls.length; j++) {
                      messages.push({
                        role: "tool",
                        content: "Error: cancelled",
                        toolCallId: toolCalls[j]!.id,
                      });
                    }
                    break;
                  }
                  output =
                    err instanceof Error
                      ? `Error: ${err.message}`
                      : `Error: ${String(err)}`;
                }

                if (isAborted()) {
                  breakOuter = true;
                  for (let j = i; j < toolCalls.length; j++) {
                    messages.push({
                      role: "tool",
                      content: "Error: cancelled",
                      toolCallId: toolCalls[j]!.id,
                    });
                  }
                  break;
                }

                await finalizeCall(
                  tc,
                  prepared.currentArgs,
                  output,
                  prepared.preSystemMessages,
                  Date.now() - toolStartMs,
                  true,
                );
              }
            }

            if (breakOuter) break;
          } else {
            // Final assistant response (no tool calls)
            const hasContent =
              typeof res.content === "string" && res.content.trim().length > 0;

            if (res.role === "assistant" && res.finishReason === "length") {
              truncated = true;
              if (!hasContent) {
                const hasReasoning =
                  typeof res.reasoningContent === "string" &&
                  res.reasoningContent.trim().length > 0;
                const message = hasReasoning
                  ? "Model output hit max_tokens during reasoning (finish_reason=length) and produced no final response. Increase --max-tokens (or /max-tokens) and retry."
                  : "Model output hit max_tokens (finish_reason=length) with empty content. Increase --max-tokens (or /max-tokens) and retry.";
                await this.journal.append({
                  type: "error",
                  runId,
                  message,
                  errorType: "provider",
                  errorCategory: "max_tokens_exceeded",
                  timestamp: Date.now(),
                });
                await runLifecycleHook(
                  "error",
                  { error: message, turnIndex },
                  turnIndex,
                );
                exitCode = EXIT_ERROR;
                break;
              }
            }

            if (hasContent) {
              await this.journal.append({
                type: "assistant:text",
                runId,
                turnIndex,
                content: res.content.trim(),
                timestamp: Date.now(),
              });
            }
            finishedNormally = true;
            break;
          }
        } finally {
          await finishTurn();
        }
      }

      if (isAborted()) {
        const reason = cancelReason ?? "external";
        await this.journal.append({
          type: "run:cancelled",
          runId,
          reason,
          timestamp: Date.now(),
        });
        exitCode = EXIT_CANCELLED;
        cancelled = { reason };
      } else if (!finishedNormally && exitCode === EXIT_OK) {
        maxTurnsReached = true;
      }
    } catch (err) {
      if (isAborted()) {
        const reason = cancelReason ?? "external";
        if (runStarted) {
          await this.journal
            .append({
              type: "run:cancelled",
              runId,
              reason,
              timestamp: Date.now(),
            })
            .catch(() => {});
        }
        exitCode = EXIT_CANCELLED;
        cancelled = { reason };
      } else {
        exitCode = EXIT_ERROR;
        if (runStarted) {
          await this.journal
            .append({
              type: "error",
              runId,
              message: err instanceof Error ? err.message : String(err),
              errorType: "harness",
              errorCategory: "internal",
              timestamp: Date.now(),
            })
            .catch(() => {});
        }
        throw err;
      }
    } finally {
      cleanup();
      await emitRunEnd().catch(() => {});
    }

    return {
      exitCode,
      ...(cancelled ? { cancelled } : {}),
      permissionDenied,
      ...(maxTurnsReached ? { maxTurnsReached } : {}),
      ...(truncated ? { truncated } : {}),
      messages: [...messages],
    };
  }
}
