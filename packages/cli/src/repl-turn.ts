import { existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import type { JsonlJournal, StreamingBus, TokenBudget } from "@helm/core";
import {
  AgentLoop,
  DEFAULT_RETRY_POLICY,
  parseUnifiedDiff,
  type Compaction,
  type ContextBuilder,
  type MessageRecord,
  type ToolRuntime,
  type WorkspaceGuard,
} from "@helm/runtime";
import type { HookRuntime } from "@helm/hooks";
import type { TelemetryManager } from "@helm/telemetry";
import type { UsageTracker } from "@helm/usage";
import {
  detectAutoMemoryTriggers,
  createAutoMemoryWrite,
  type MemoryStore,
} from "@helm/memory";
import type { CheckpointManager, FileSnapshot } from "@helm/checkpoint";
import { theme } from "./theme.js";
import { isBinary, collapseOutput } from "./sanitize.js";
import type { TurnStateMachine } from "./state-machine.js";
import {
  renderAssistantCard,
  renderErrorCard,
  renderSystemNotice,
  pickVerb,
} from "./transcript.js";
import { computeUnifiedDiff, renderUnifiedDiff } from "./diff.js";
import { expandFileMentions } from "./mentions.js";
import { SPIN_VERBS, Spinner, type StatusController } from "./repl-ui.js";
import type { StreamAndJournalController } from "./repl-journal.js";
import type { LastTurnSnapshot } from "./repl-commands.js";
import type { BudgetMode, ReplConfig, ReplProviderKind } from "./repl-types.js";

const FILE_MUTATING_TOOLS = new Set([
  "write",
  "edit",
  "multi_edit",
  "delete_file",
  "apply_patch",
]);

/**
 * Extract unique workspace-validated target file paths from a unified diff string
 * for `apply_patch` checkpointing. Invalid or `/dev/null` paths are safely ignored.
 */
export function extractApplyPatchPaths(
  patchText: string,
  workspaceGuard: WorkspaceGuard,
): string[] {
  if (!patchText.trim()) return [];
  let parsed;
  try {
    parsed = parseUnifiedDiff(patchText);
  } catch {
    return [];
  }
  const resolvedPaths: string[] = [];
  const seen = new Set<string>();
  for (const fp of parsed) {
    for (const candidate of [fp.oldPath, fp.newPath]) {
      if (!candidate) continue;
      try {
        const validated = workspaceGuard.validate(candidate);
        if (!seen.has(validated)) {
          seen.add(validated);
          resolvedPaths.push(validated);
        }
      } catch {
        // Ignore invalid paths here; apply_patch itself will reject the patch atomically.
      }
    }
  }
  return resolvedPaths;
}

export interface ReplTurnContext {
  config: ReplConfig;
  runId: string;
  workspaceRoot: string;
  providerKind: ReplProviderKind;
  budgetMode: BudgetMode;
  journal: JsonlJournal;
  toolRuntime: ToolRuntime;
  workspaceGuard: WorkspaceGuard;
  contextBuilder: ContextBuilder;
  hookRuntime: HookRuntime;
  telemetry: TelemetryManager;
  usageTracker: UsageTracker;
  memoryStore?: MemoryStore;
  checkpointMgr: CheckpointManager;
  streamingBus?: StreamingBus;
  sm: TurnStateMachine;
  status: StatusController;
  streamJournal: StreamAndJournalController;
  seenRuleSources: Set<string>;
  preEditSnapshots: Map<string, FileSnapshot[]>;
  activeToolSpans: Map<string, string>;

  getModelName(): string;
  getActiveMaxTokens(): number | undefined;
  getPlanMode(): boolean;
  getTokenBudget(): TokenBudget;
  getCompaction(): Compaction | undefined;
  getMessageHistory(): MessageRecord[];
  setMessageHistory(msgs: MessageRecord[]): void;
  getTurnCount(): number;
  incrementTurnCount(): number;
  setLastCollapsedToolOutput(val: { toolName: string; output: string } | null): void;
  setLastTurnSnapshot(snap: LastTurnSnapshot | null): void;
  setActiveTurnController(ctrl: AbortController | null): void;
  setActiveTurnPromise(p: Promise<void> | null): void;
  updateContextPct(): void;
  saveCurrentSession(): void;
}

export async function executeAgentTurn(
  ctx: ReplTurnContext,
  trimmed: string,
): Promise<{ blockedByHook: boolean }> {
  // Expand @file / @dir mentions within workspace boundaries
  const mentionRes = expandFileMentions(trimmed, ctx.workspaceGuard);
  for (const att of mentionRes.attachments) {
    ctx.status.emit(renderSystemNotice(`Attached ${att.path} (${att.lines} lines)`, theme));
  }
  for (const w of mentionRes.warnings) {
    ctx.status.emit(renderSystemNotice(w, theme));
  }

  // Execute user:prompt hook before starting the turn
  let promptToSend = mentionRes.expandedPrompt;
  try {
    const promptHook = await ctx.hookRuntime.execute("user:prompt", { prompt: trimmed });
    if (promptHook) {
      for (const hrRes of promptHook.results) {
        ctx.telemetry.recordHookExecute("user:prompt", hrRes.durationMs);
        if (hrRes.error) {
          await ctx.journal.append({
            type: "hook:error",
            runId: ctx.runId,
            turnIndex: ctx.getTurnCount() + 1,
            hookEvent: "user:prompt",
            error: hrRes.error,
            durationMs: hrRes.durationMs,
            timestamp: Date.now(),
          });
        } else {
          await ctx.journal.append({
            type: "hook:execute",
            runId: ctx.runId,
            turnIndex: ctx.getTurnCount() + 1,
            hookEvent: "user:prompt",
            status: hrRes.timedOut ? "timeout" : "success",
            durationMs: hrRes.durationMs,
            timestamp: Date.now(),
          });
        }
      }
      if (promptHook.decision === "deny") {
        await ctx.journal.append({
          type: "hook:deny",
          runId: ctx.runId,
          turnIndex: ctx.getTurnCount() + 1,
          hookEvent: "user:prompt",
          reason: promptHook.reason ?? "Denied by user:prompt hook",
          timestamp: Date.now(),
        });
        ctx.status.emit(
          renderErrorCard(`Prompt blocked by hook: ${promptHook.reason ?? "denied"}`, theme),
        );
        return { blockedByHook: true };
      }
      if (promptHook.systemMessages.length > 0) {
        promptToSend = `${promptToSend}\n\n[Hook context]\n${promptHook.systemMessages.join("\n")}`;
      }
    }
  } catch {
    // Non-fatal
  }

  const historyBeforeTurn = ctx.getMessageHistory();
  ctx.setLastTurnSnapshot({
    prompt: trimmed,
    historyLengthBeforeTurn: historyBeforeTurn.length,
  });

  const turnCount = ctx.incrementTurnCount();
  ctx.sm.send("sending");

  const promptCp = ctx.checkpointMgr.createFromPrompt(trimmed, historyBeforeTurn.length);
  if (promptCp) {
    await ctx.journal.append({
      type: "checkpoint:create",
      runId: ctx.runId,
      checkpointId: promptCp.id,
      checkpointType: "prompt",
      files: [],
      conversationIndex: historyBeforeTurn.length,
      timestamp: Date.now(),
    });
  }

  ctx.streamJournal.resetForNewTurn();
  ctx.streamingBus?.resetStats();

  const turnController = new AbortController();
  ctx.setActiveTurnController(turnController);

  ctx.status.state.turnStart = Date.now();
  ctx.status.state.durationMs = 0;
  ctx.status.paintStatusBar();

  const verb = SPIN_VERBS[(turnCount - 1) % SPIN_VERBS.length]!;
  const spinner = new Spinner(verb);
  ctx.status.setSpinner(spinner);
  spinner.start();

  const runTurn = async (): Promise<void> => {
    try {
      ctx.sm.send("running");
      const retryCount = ctx.config.retries ?? 2;
      const retryPolicy =
        ctx.providerKind !== "scripted" && retryCount > 0
          ? { ...DEFAULT_RETRY_POLICY, maxAttempts: retryCount + 1 }
          : undefined;
      const loop = new AgentLoop(ctx.config.provider, ctx.toolRuntime, ctx.journal, {
        maxTurns: ctx.config.maxTurns ?? 10,
        signal: turnController.signal,
        tokenBudget: ctx.getTokenBudget(),
        budgetMode: ctx.budgetMode,
        planMode: ctx.getPlanMode(),
        maxCompactionsPerRun: 5,
        contextBuilder: ctx.contextBuilder,
        compaction: ctx.getCompaction(),
        hookRuntime: ctx.hookRuntime,
        streamingBus: ctx.streamingBus,
        parallelReadOnlyTools: !ctx.config.noParallelTools,
        ...(retryPolicy ? { retryPolicy } : {}),
        resolveUsageMeta: (usage) => {
          const activeMeta = ctx.config.getActiveProviderMeta?.() ?? {
            provider: ctx.providerKind,
            model: ctx.getModelName(),
          };
          const deltaCost = ctx.usageTracker.recordTokens(
            {
              input_tokens: usage.inputTokens,
              cached_tokens: usage.cachedTokens ?? 0,
              cache_creation_tokens: usage.cacheCreationTokens ?? 0,
              output_tokens: usage.outputTokens,
              reasoning_tokens: usage.reasoningTokens ?? 0,
            },
            activeMeta,
          );
          ctx.status.state.cost = ctx.usageTracker.getSessionCost().total_cost;
          return {
            provider: activeMeta.provider,
            model: activeMeta.model,
            costUsd: deltaCost.total_cost,
          };
        },
        onProviderResponse: ({ message, durationMs }) => {
          const usage = message.role === "assistant" ? message.usage : undefined;
          ctx.telemetry.recordApiRequest(
            durationMs,
            usage?.inputTokens,
            usage?.outputTokens,
            ctx.getModelName(),
          );
          if (usage && !ctx.config.noBudget) {
            const budgetCheck = ctx.usageTracker.checkBudget();
            if (!budgetCheck.ok) {
              ctx.status.emit(renderErrorCard(`Budget exceeded: ${budgetCheck.message}`, theme));
              if (!turnController.signal.aborted) {
                if (ctx.sm.canSend("cancelling")) ctx.sm.send("cancelling");
                turnController.abort();
              }
            } else if (budgetCheck.warning) {
              ctx.status.emit(renderSystemNotice(`Budget warning: ${budgetCheck.message}`, theme));
            }
          }
        },
        onToolStart: ({ toolName, args, toolCallId }) => {
          const { spanId } = ctx.telemetry.traces.startSpan(`tool:${toolName}`, undefined, undefined, {
            toolName,
            toolCallId,
          });
          ctx.activeToolSpans.set(toolCallId, spanId);

          const rawFilePath = typeof args.filePath === "string" ? args.filePath : "";
          const touchedForRules: string[] = [];

          if (toolName === "apply_patch") {
            const patchPaths = extractApplyPatchPaths(
              typeof args.patch === "string" ? args.patch : "",
              ctx.workspaceGuard,
            );
            const snaps: FileSnapshot[] = [];
            for (const targetPath of patchPaths) {
              touchedForRules.push(targetPath);
              const snap = ctx.checkpointMgr.snapshotFile(targetPath);
              if (snap) snaps.push(snap);
            }
            if (snaps.length > 0) {
              ctx.preEditSnapshots.set(toolCallId, snaps);
            }
          } else if (FILE_MUTATING_TOOLS.has(toolName) && rawFilePath) {
            let resolvedTarget: string | null = null;
            try {
              resolvedTarget = ctx.workspaceGuard.validate(rawFilePath);
            } catch {
              resolvedTarget = null;
            }
            if (resolvedTarget) {
              touchedForRules.push(rawFilePath);
              const snap = ctx.checkpointMgr.snapshotFile(resolvedTarget);
              if (snap) ctx.preEditSnapshots.set(toolCallId, [snap]);
            }
          } else if (toolName === "read" && rawFilePath) {
            touchedForRules.push(rawFilePath);
          }

          if (ctx.memoryStore && touchedForRules.length > 0) {
            for (const fp of touchedForRules) {
              const matchedRules = ctx.memoryStore.getRulesForFile(fp);
              for (const rule of matchedRules) {
                if (!ctx.seenRuleSources.has(rule.source)) {
                  ctx.seenRuleSources.add(rule.source);
                  ctx.status.emit(
                    renderSystemNotice(`Loaded rule: ${rule.description || rule.source}`, theme),
                  );
                }
              }
            }
          }
        },
        onToolComplete: async ({ toolName, args, output, durationMs, isError, toolCallId }) => {
          const spanId = ctx.activeToolSpans.get(toolCallId);
          if (spanId) {
            ctx.activeToolSpans.delete(toolCallId);
            ctx.telemetry.traces.endSpan(
              spanId,
              isError ? "error" : "ok",
              isError ? output.slice(0, 200) : undefined,
            );
          }
          ctx.telemetry.recordToolCall(toolName, durationMs, isError);

          if (!isBinary(Buffer.from(output)) && collapseOutput(output).collapsed) {
            ctx.setLastCollapsedToolOutput({ toolName, output });
          }

          const snaps = ctx.preEditSnapshots.get(toolCallId);
          ctx.preEditSnapshots.delete(toolCallId);
          if (FILE_MUTATING_TOOLS.has(toolName) && !isError && snaps && snaps.length > 0) {
            const filePaths = snaps.map((s) => s.path);
            const desc =
              toolName === "apply_patch"
                ? snaps.length === 1
                  ? relative(ctx.workspaceRoot, snaps[0]!.path) || snaps[0]!.path
                  : `apply_patch (${snaps.length} files)`
                : typeof args.filePath === "string"
                  ? args.filePath
                  : "file edit";
            const historyLen = ctx.getMessageHistory().length;
            const cp = ctx.checkpointMgr.createFromFileEdit(filePaths, historyLen, desc, snaps);
            if (cp) {
              await ctx.journal.append({
                type: "checkpoint:create",
                runId: ctx.runId,
                checkpointId: cp.id,
                checkpointType: "file_edit",
                files: filePaths,
                conversationIndex: historyLen,
                timestamp: Date.now(),
              });
            }
            if (toolName !== "delete_file") {
              for (const snap of snaps) {
                if (snap.encoding === "base64" || !existsSync(snap.path)) continue;
                try {
                  const buf = readFileSync(snap.path);
                  if (!isBinary(buf)) {
                    const oldText = snap.existed === false ? "" : snap.content;
                    const label =
                      toolName === "apply_patch"
                        ? relative(ctx.workspaceRoot, snap.path) || snap.path
                        : desc;
                    const diffText = computeUnifiedDiff(oldText, buf.toString("utf-8"), label);
                    if (diffText) {
                      ctx.status.emit(renderUnifiedDiff(diffText, theme, 25));
                    }
                  }
                } catch {
                  // Non-fatal diff preview error
                }
              }
            }
          }
        },
      });

      const result = await loop.run(
        `${ctx.runId}-t${turnCount}`,
        promptToSend,
        historyBeforeTurn,
      );
      ctx.status.stopSpinner();
      ctx.streamJournal.flushLineBreak();
      ctx.streamJournal.clearPendingNonStreamedText();
      if (ctx.sm.canSend("completed")) ctx.sm.send("completed");

      if (result.cancelled) {
        ctx.status.emit(theme.dim(`(Turn cancelled: ${result.cancelled.reason})`));
      }

      const lastMessage = result.messages[result.messages.length - 1];
      if (lastMessage?.role === "assistant" && lastMessage.content) {
        if (ctx.streamJournal.getStreamedTextThisTurn()) {
          const durationMs = Date.now() - ctx.status.state.turnStart;
          const stats = ctx.streamingBus?.stats;
          const textChars = stats?.textChars ?? stats?.textTokens ?? 0;
          const thinkPart =
            stats && stats.thinkingChars > 0 ? `, ${stats.thinkingChars} thinking chars` : "";
          const statsLine = stats
            ? theme.dim(
                `  ↳ ${textChars} chars${thinkPart}, ${stats.toolCallDeltaCount} tool deltas, ${(durationMs / 1000).toFixed(1)}s`,
              )
            : theme.dim(`  ↳ ${(durationMs / 1000).toFixed(1)}s`);
          console.log(statsLine);
        } else {
          const durationMs = Date.now() - ctx.status.state.turnStart;
          console.log(
            "\n" +
              renderAssistantCard(
                lastMessage.content,
                durationMs,
                pickVerb(turnCount - 1),
                theme,
              ),
          );
        }

        if (ctx.memoryStore && !ctx.config.noAutoMemory && !result.cancelled) {
          const trigger = detectAutoMemoryTriggers(trimmed, lastMessage.content);
          if (trigger) {
            ctx.memoryStore.writeAutoMemory(
              createAutoMemoryWrite(trigger, trimmed, lastMessage.content.slice(0, 200)),
            );
            await ctx.journal.append({
              type: "memory:write",
              runId: ctx.runId,
              memoryType: "auto",
              trigger,
              timestamp: Date.now(),
            });
          }
        }
      }

      if (result.truncated) {
        const limitLabel = ctx.config.getMaxTokens?.() ?? ctx.getActiveMaxTokens();
        if (result.exitCode !== 0) {
          ctx.status.emit(
            renderSystemNotice(
              `Hint: output hit max_tokens (${limitLabel ?? "default"}). Raise with /max-tokens <n>.`,
              theme,
            ),
          );
        } else {
          ctx.status.emit(
            renderSystemNotice(
              `Output truncated (finish_reason=length, max_tokens=${limitLabel ?? "default"}). Use /max-tokens <n> to increase.`,
              theme,
            ),
          );
        }
      }

      if (result.maxTurnsReached) {
        ctx.status.emit(
          renderSystemNotice(
            `Reached max turns (${ctx.config.maxTurns ?? 10}). Continue the conversation or raise --max-turns.`,
            theme,
          ),
        );
      }

      ctx.setMessageHistory(result.messages);
      ctx.updateContextPct();
      ctx.saveCurrentSession();
      ctx.status.state.durationMs = Date.now() - ctx.status.state.turnStart;
      ctx.status.state.currentTool = null;
      ctx.status.state.thinkingChars = 0;
      ctx.status.state.turnStart = 0;
      ctx.status.syncBgTasks();
    } catch (err) {
      ctx.status.stopSpinner();
      ctx.streamJournal.flushLineBreak();
      ctx.streamJournal.clearPendingNonStreamedText();
      if (ctx.sm.canSend("failed")) ctx.sm.send("failed");
      ctx.status.emit(renderErrorCard(err instanceof Error ? err.message : String(err), theme));
    } finally {
      ctx.setActiveTurnController(null);
      ctx.streamJournal.clearPendingCalls();
      ctx.status.state.currentTool = null;
      ctx.status.state.thinkingChars = 0;
      for (const [, spanId] of ctx.activeToolSpans) {
        ctx.telemetry.traces.endSpan(spanId, "error", "turn ended");
      }
      ctx.activeToolSpans.clear();
      ctx.preEditSnapshots.clear();
      if (ctx.sm.state !== "idle" && ctx.sm.canSend("idle")) ctx.sm.send("idle");
    }
  };

  const turnPromise = runTurn();
  ctx.setActiveTurnPromise(turnPromise);
  await turnPromise;
  ctx.setActiveTurnPromise(null);

  return { blockedByHook: false };
}
