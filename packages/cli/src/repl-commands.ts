import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import { promisify } from "node:util";
import type * as readline from "node:readline";
import {
  RiskLevel,
  TokenBudget,
  type JsonlJournal,
  type Message,
  type PermissionPolicy,
  type Tool,
} from "@helm/core";
import {
  Compaction,
  type BackgroundTaskManager,
  type CompactionStrategy,
  type MessageRecord,
  type TaskStore,
  type TokenCounter,
  type ToolRuntime,
  type ContextBuilder,
  type WorkspaceGuard,
} from "@helm/runtime";
import type { CheckpointManager } from "@helm/checkpoint";
import type { UsageTracker } from "@helm/usage";
import {
  theme,
  VALID_THEME_PRESETS,
  getActiveThemeName,
  setActiveTheme,
} from "./theme.js";
import { sanitize } from "./sanitize.js";
import { renderErrorCard, renderSystemNotice } from "./transcript.js";
import { renderUnifiedDiff } from "./diff.js";
import { scaffoldWorkspace } from "./init.js";
import type { SavedSession, SessionStore } from "./session-store.js";
import { isThemePreset, parseModelAnnotation } from "./cli-config.js";
import { formatRiskLabel, padVis, type StatusController } from "./repl-ui.js";
import type { MenuController } from "./repl-menu.js";
import type {
  BudgetMode,
  ModelInfo,
  ReplConfig,
  ReplProviderKind,
} from "./repl-types.js";

const execFileAsync = promisify(execFile);

export interface LastTurnSnapshot {
  prompt: string;
  historyLengthBeforeTurn: number;
}

export interface ReplCommandContext {
  config: ReplConfig;
  isTTY: boolean;
  runId: string;
  workspaceRoot: string;
  providerKind: ReplProviderKind;
  budgetMode: BudgetMode;
  systemMessage: MessageRecord | null;
  journal: JsonlJournal;
  toolRuntime: ToolRuntime;
  workspaceGuard: WorkspaceGuard;
  taskStore: TaskStore;
  shellEscapeTool: Tool;
  bgManager?: BackgroundTaskManager;
  sessionStore: SessionStore;
  usageTracker: UsageTracker;
  tokenCounter: TokenCounter;
  contextBuilder: ContextBuilder;
  checkpointMgr: CheckpointManager;
  status: StatusController;
  menu: MenuController;
  rl: readline.Interface;
  seenRuleSources: Set<string>;

  getModelName(): string;
  setModelName(name: string): void;
  getRawModelName(): string;
  setRawModelName(name: string): void;
  getActiveMaxTokens(): number | undefined;
  setActiveMaxTokens(n: number): void;
  getShowThinking(): boolean;
  setShowThinking(v: boolean): void;
  getPlanMode(): boolean;
  setPlanMode(v: boolean): void;
  getPermissionPolicy(): PermissionPolicy | undefined;
  setPermissionPolicy(p: PermissionPolicy | undefined): void;
  syncApprovalMode(): void;
  getTokenBudget(): TokenBudget;
  setTokenBudgetMax(maxTokens: number): void;
  getMessageHistory(): MessageRecord[];
  setMessageHistory(msgs: MessageRecord[]): void;
  getTurnCount(): number;
  setTurnCount(n: number): void;
  getActiveSessionId(): string;
  setActiveSessionId(id: string): void;
  getActiveSessionCreatedAt(): string;
  setActiveSessionCreatedAt(ts: string): void;
  getLastCollapsedToolOutput(): { toolName: string; output: string } | null;
  setLastCollapsedToolOutput(val: { toolName: string; output: string } | null): void;
  getLastTurnSnapshot(): LastTurnSnapshot | null;
  setLastTurnSnapshot(snap: LastTurnSnapshot | null): void;
  setReplClosing(closing: boolean): void;
  updateContextPct(): void;
}

export type DirectCommandResult =
  | { kind: "handled" }
  | { kind: "unhandled" }
  | { kind: "exit" }
  | { kind: "menu" }
  | { kind: "retry"; prompt: string };

export async function runManualCompaction(
  ctx: ReplCommandContext,
  strategyOverride?: CompactionStrategy,
): Promise<void> {
  const strategy = strategyOverride ?? ctx.config.compaction ?? "truncate";
  try {
    const compactor = new Compaction({
      strategy,
      provider: ctx.config.provider,
      tokenCounter: ctx.tokenCounter,
      keepRecentTurns: ctx.config.compactionKeepTurns,
      systemPrompt: ctx.systemMessage?.content ?? null,
      pruneStaleToolOutputs: true,
    });
    const compacted = await compactor.compact(
      ctx.getMessageHistory() as unknown as Message[],
      ctx.toolRuntime.list(),
    );
    if (!compacted.didCompact) {
      ctx.status.emit(
        renderSystemNotice(`Nothing to compact (${compacted.messageCountBefore} messages).`, theme),
      );
      return;
    }
    ctx.setMessageHistory(compacted.messages as MessageRecord[]);
    ctx.updateContextPct();
    await ctx.journal.append({
      type: "compaction",
      runId: ctx.runId,
      turnIndex: ctx.getTurnCount(),
      strategy: compacted.strategyUsed ?? strategy,
      messageCountBefore: compacted.messageCountBefore,
      messageCountAfter: compacted.messageCountAfter,
      tokensEstimatedBefore: compacted.tokensEstimatedBefore,
      tokensEstimatedAfter: compacted.tokensEstimatedAfter,
      timestamp: Date.now(),
    });
  } catch (err) {
    ctx.status.emit(
      renderErrorCard(
        `Compaction failed: ${err instanceof Error ? err.message : String(err)}`,
        theme,
      ),
    );
  }
}

export async function handleRewindAction(
  ctx: ReplCommandContext,
  cpId: string,
  actionArg: string,
): Promise<void> {
  const actionMap: Record<
    string,
    "code+conversation" | "conversation" | "code" | "summarize_from" | "summarize_up_to" | "cancel"
  > = {
    "1": "code+conversation",
    "code+conversation": "code+conversation",
    "2": "conversation",
    conversation: "conversation",
    "3": "code",
    code: "code",
    "4": "summarize_from",
    summarize_from: "summarize_from",
    "5": "summarize_up_to",
    summarize_up_to: "summarize_up_to",
    "6": "cancel",
    cancel: "cancel",
  };
  const action = actionMap[actionArg];
  if (!action) {
    console.log(
      "Usage: /rewind <checkpoint-id> <1-6|code+conversation|conversation|code|summarize_from|summarize_up_to|cancel>",
    );
    return;
  }
  if (action === "cancel") {
    console.log(theme.dim("Rewind cancelled."));
    return;
  }
  const result = ctx.checkpointMgr.restore(cpId, action);
  if (!result) {
    console.log(theme.dim(`Checkpoint "${cpId}" not found.`));
    return;
  }

  const history = ctx.getMessageHistory();
  if (action === "summarize_from" || action === "summarize_up_to") {
    const sysCount = ctx.systemMessage ? 1 : 0;
    const boundary = Math.max(sysCount, Math.min(history.length, result.conversationIndex));
    const beforeCount = history.length;
    const compactor = new Compaction({
      strategy: ctx.config.compaction ?? "truncate",
      provider: ctx.config.provider,
      tokenCounter: ctx.tokenCounter,
      keepRecentTurns: 1,
      systemPrompt: null,
    });
    if (action === "summarize_from") {
      const head = history.slice(0, boundary);
      const tail = history.slice(boundary);
      const compacted = await compactor.compact(tail as unknown as Message[], ctx.toolRuntime.list());
      if (!compacted.didCompact) {
        console.log(
          theme.dim(`Not enough turns to summarize from ${cpId} (${tail.length} messages).`),
        );
        return;
      }
      ctx.setMessageHistory([...head, ...(compacted.messages as MessageRecord[])]);
    } else {
      const sys = history.slice(0, sysCount);
      const target = history.slice(sysCount, boundary);
      const tail = history.slice(boundary);
      const compacted = await compactor.compact(
        target as unknown as Message[],
        ctx.toolRuntime.list(),
      );
      if (!compacted.didCompact) {
        console.log(
          theme.dim(`Not enough turns to summarize up to ${cpId} (${target.length} messages).`),
        );
        return;
      }
      ctx.setMessageHistory([...sys, ...(compacted.messages as MessageRecord[]), ...tail]);
    }
    ctx.setLastTurnSnapshot(null);
    ctx.updateContextPct();
    await ctx.journal.append({
      type: "checkpoint:summarize",
      runId: ctx.runId,
      checkpointId: cpId,
      direction: action === "summarize_from" ? "from_here" : "up_to_here",
      messageCountBefore: beforeCount,
      messageCountAfter: ctx.getMessageHistory().length,
      timestamp: Date.now(),
    });
    return;
  }

  if (action === "code+conversation" || action === "conversation") {
    const minLen = ctx.systemMessage ? 1 : 0;
    const targetLen = Math.max(minLen, Math.min(history.length, result.conversationIndex));
    ctx.setMessageHistory(history.slice(0, targetLen));
    ctx.setLastTurnSnapshot(null);
    ctx.updateContextPct();
  }
  await ctx.journal.append({
    type: "checkpoint:restore",
    runId: ctx.runId,
    checkpointId: cpId,
    action,
    filesRestored: result.filesRestored,
    timestamp: Date.now(),
  });
  console.log(
    theme.dim(
      `Restored ${cpId} (${action}): ${result.filesRestored.length} restored` +
        (result.filesRemoved?.length ? `, ${result.filesRemoved.length} removed` : "") +
        (result.errors?.length ? `, ${result.errors.length} error(s)` : ""),
    ),
  );
  if (result.errors?.length) {
    for (const e of result.errors) {
      ctx.status.emit(renderErrorCard(`Restore error for ${e.path}: ${e.error}`, theme));
    }
  }
}

function resolveSwitchedModelInfo(ctx: ReplCommandContext, nextModel: string): ModelInfo {
  if (ctx.config.getModelInfo) {
    return ctx.config.getModelInfo();
  }
  const maybeProvider = ctx.config.provider as {
    getModel?: () => string;
    getRawModel?: () => string;
    getContextWindowHint?: () => number | undefined;
  };
  if (typeof maybeProvider.getModel === "function") {
    const parsed = parseModelAnnotation(nextModel);
    return {
      model: maybeProvider.getModel(),
      rawModel: maybeProvider.getRawModel?.() ?? parsed.rawModel,
      contextWindowHint: maybeProvider.getContextWindowHint?.() ?? parsed.contextWindowHint,
    };
  }
  return parseModelAnnotation(nextModel);
}

export async function handleDirectSlashCommand(
  ctx: ReplCommandContext,
  trimmed: string,
): Promise<DirectCommandResult> {
  if (trimmed === "/") {
    if (ctx.isTTY) {
      ctx.menu.activate();
      return { kind: "menu" };
    }
    const entries = ctx.menu.buildMenuEntries();
    console.log(theme.bold("Commands:"));
    for (const e of entries) {
      console.log(`  ${theme.bold(e.name.padEnd(16))} ${theme.dim(e.description)}`);
    }
    return { kind: "handled" };
  }

  const parts = trimmed.split(/\s+/);
  const cmd = parts[0]!.toLowerCase();

  switch (cmd) {
    case "/quit":
    case "/q":
      ctx.setReplClosing(true);
      console.log(theme.bold("Goodbye."));
      ctx.rl.close();
      return { kind: "exit" };

    case "/model": {
      const nextModel = parts.slice(1).join(" ").trim();
      if (!nextModel) {
        const modelName = ctx.getModelName();
        const rawModelName = ctx.getRawModelName();
        const rawSuffix =
          rawModelName && rawModelName !== modelName ? ` (raw: ${rawModelName})` : "";
        console.log(theme.dim(`Provider: ${ctx.providerKind}, Model: ${modelName}${rawSuffix}`));
      } else {
        try {
          if (ctx.config.onSwitchModel) {
            ctx.config.onSwitchModel(nextModel);
          } else {
            (ctx.config.provider as { setModel?: (m: string) => void }).setModel?.(nextModel);
          }
          const info = resolveSwitchedModelInfo(ctx, nextModel);
          ctx.setModelName(info.model);
          ctx.setRawModelName(info.rawModel);
          ctx.usageTracker.setModel(info.model);
          ctx.status.state.model = info.model;
          if (info.contextWindowHint !== undefined) {
            ctx.setTokenBudgetMax(info.contextWindowHint);
            ctx.updateContextPct();
          }
          ctx.status.paintStatusBar();
          const detail =
            info.rawModel !== info.model ? ` (api: ${info.model})` : "";
          console.log(theme.dim(`Model switched to: ${nextModel}${detail}`));
        } catch (err) {
          ctx.status.emit(
            renderErrorCard(
              `Failed to switch model: ${err instanceof Error ? err.message : String(err)}`,
              theme,
            ),
          );
        }
      }
      return { kind: "handled" };
    }

    case "/config": {
      const effectiveMaxTokens = ctx.config.getMaxTokens?.() ?? ctx.getActiveMaxTokens();
      const modelName = ctx.getModelName();
      const rawModelName = ctx.getRawModelName();
      const modelDisplay =
        rawModelName && rawModelName !== modelName
          ? `${modelName} (raw: ${rawModelName})`
          : modelName;
      const policy = ctx.getPermissionPolicy();
      const riskSuffix = policy?.riskThreshold
        ? ` (threshold: ${formatRiskLabel(policy.riskThreshold)})`
        : "";
      const toolTimeout = ctx.toolRuntime.getDefaultTimeout();
      const promptCacheVal = ctx.config.getPromptCaching?.() ?? ctx.config.promptCaching;
      const promptCacheLabel =
        promptCacheVal === undefined ? "n/a" : promptCacheVal ? "on" : "off";
      console.log(theme.bold("Session Configuration"));
      console.log(theme.dim(`  Provider:       ${ctx.providerKind} (${ctx.config.providerName})`));
      console.log(theme.dim(`  Base URL:       ${ctx.config.baseUrl ?? "(preset default)"}`));
      console.log(theme.dim(`  Model:          ${modelDisplay}`));
      console.log(theme.dim(`  Max Tokens:     ${effectiveMaxTokens ?? "(provider default)"}`));
      console.log(theme.dim(`  Prompt Cache:   ${promptCacheLabel}`));
      console.log(theme.dim(`  Token Budget:   ${ctx.getTokenBudget().maxTokens} (${ctx.budgetMode})`));
      console.log(
        theme.dim(
          `  Compaction:     ${ctx.config.compaction ? `${ctx.config.compaction} (keep ${ctx.config.compactionKeepTurns})` : "disabled"}`,
        ),
      );
      console.log(theme.dim(`  Mode:           ${ctx.status.state.mode}${riskSuffix}`));
      console.log(theme.dim(`  Plan Mode:      ${ctx.getPlanMode() ? "on (read-only)" : "off"}`));
      console.log(theme.dim(`  Thinking:       ${ctx.getShowThinking() ? "on" : "off"}`));
      console.log(theme.dim(`  Tool Stream:    ${!ctx.config.noToolStream ? "on" : "off"}`));
      console.log(theme.dim(`  Tool Timeout:   ${toolTimeout !== undefined ? `${toolTimeout}ms` : "none"}`));
      console.log(theme.dim(`  Retries:        ${ctx.config.retries ?? 2}`));
      console.log(theme.dim(`  Parallel Tools: ${!ctx.config.noParallelTools ? "on" : "off"}`));
      if (ctx.bgManager) {
        console.log(theme.dim(`  Background:     ${ctx.bgManager.runningCount()} running`));
      }
      console.log(theme.dim(`  Workspace:      ${ctx.workspaceRoot}`));
      if (ctx.config.configPath) {
        console.log(theme.dim(`  Settings File:  ${ctx.config.configPath}`));
      }
      return { kind: "handled" };
    }

    case "/max-tokens": {
      const rawVal = parts[1]?.trim();
      if (!rawVal) {
        const current = ctx.config.getMaxTokens?.() ?? ctx.getActiveMaxTokens();
        console.log(theme.dim(`Max output tokens: ${current ?? "(provider default)"}`));
      } else {
        const v = Number(rawVal);
        if (!Number.isInteger(v) || v <= 0) {
          console.log("Usage: /max-tokens <positive-integer>");
        } else {
          try {
            if (ctx.config.onSetMaxTokens) {
              ctx.config.onSetMaxTokens(v);
            } else {
              (ctx.config.provider as { setMaxTokens?: (n: number) => void }).setMaxTokens?.(v);
            }
            ctx.setActiveMaxTokens(v);
            console.log(theme.dim(`Max output tokens set to: ${v}`));
          } catch (err) {
            ctx.status.emit(
              renderErrorCard(
                `Failed to set max tokens: ${err instanceof Error ? err.message : String(err)}`,
                theme,
              ),
            );
          }
        }
      }
      return { kind: "handled" };
    }

    case "/thinking": {
      const arg = parts[1]?.trim().toLowerCase();
      if (!arg) {
        console.log(theme.dim(`Thinking preview: ${ctx.getShowThinking() ? "on" : "off"}`));
      } else if (arg === "on" || arg === "true" || arg === "1") {
        ctx.setShowThinking(true);
        console.log(theme.dim("Thinking preview: on"));
      } else if (arg === "off" || arg === "false" || arg === "0") {
        ctx.setShowThinking(false);
        console.log(theme.dim("Thinking preview: off"));
      } else {
        console.log("Usage: /thinking [on|off]");
      }
      return { kind: "handled" };
    }

    case "/plan": {
      const arg = parts[1]?.trim().toLowerCase();
      if (!arg) {
        console.log(
          theme.dim(`Plan mode: ${ctx.getPlanMode() ? "on (read-only)" : "off"}`),
        );
      } else if (arg === "on" || arg === "true" || arg === "1") {
        ctx.setPlanMode(true);
        ctx.syncApprovalMode();
        ctx.status.paintStatusBar();
        console.log(theme.dim("Plan mode: on (read-only tools only)"));
      } else if (arg === "off" || arg === "false" || arg === "0") {
        ctx.setPlanMode(false);
        ctx.syncApprovalMode();
        ctx.status.paintStatusBar();
        console.log(
          theme.dim(`Plan mode: off (restored mode: ${ctx.status.state.mode})`),
        );
      } else if (arg === "toggle") {
        const next = !ctx.getPlanMode();
        ctx.setPlanMode(next);
        ctx.syncApprovalMode();
        ctx.status.paintStatusBar();
        console.log(
          theme.dim(
            next
              ? "Plan mode: on (read-only tools only)"
              : `Plan mode: off (restored mode: ${ctx.status.state.mode})`,
          ),
        );
      } else {
        console.log("Usage: /plan [on|off]");
      }
      return { kind: "handled" };
    }

    case "/bg": {
      if (!ctx.bgManager) {
        console.log(theme.dim("Background shell tasks are unavailable (bash is disabled)."));
        return { kind: "handled" };
      }
      const sub = parts[1]?.toLowerCase() ?? "list";
      if (sub === "list") {
        const tasks = ctx.bgManager.list();
        ctx.status.syncBgTasks();
        if (tasks.length === 0) {
          console.log(theme.dim("No background tasks."));
        } else {
          console.log(theme.bold(`Background tasks (${tasks.length}):`));
          for (const t of tasks) {
            const exitPart = t.exitCode !== null ? ` exit=${t.exitCode}` : "";
            const pidPart = t.pid !== null ? ` pid=${t.pid}` : "";
            console.log(
              `  ${theme.bold(t.id)}  [${t.status}${exitPart}]${pidPart}  ${t.command}`,
            );
          }
        }
      } else if (sub === "output" && parts[2]) {
        const taskId = parts[2];
        let tailLines: number | undefined;
        if (parts[3] !== undefined) {
          const parsedTail = Number(parts[3]);
          if (!Number.isInteger(parsedTail) || parsedTail < 0) {
            console.log("Usage: /bg output <id> [tailLines]");
            return { kind: "handled" };
          }
          tailLines = parsedTail;
        }
        const out = await ctx.bgManager.getOutput(taskId, { tailLines });
        ctx.status.syncBgTasks();
        if (!out) {
          console.log(theme.dim(`Background task "${taskId}" not found.`));
        } else {
          const exitPart = out.exitCode !== null ? ` exit=${out.exitCode}` : "";
          console.log(theme.bold(`── ${out.id} [${out.status}${exitPart}]: ${out.command} ──`));
          if (out.stdout) {
            process.stdout.write(sanitize(out.stdout) + (out.stdout.endsWith("\n") ? "" : "\n"));
          }
          if (out.stderr) {
            console.log(theme.warning(sanitize(out.stderr).trimEnd()));
          }
          if (!out.stdout && !out.stderr) {
            console.log(theme.dim("(no output yet)"));
          }
        }
      } else if (sub === "kill" && parts[2]) {
        const taskId = parts[2];
        const info = await ctx.bgManager.kill(taskId);
        ctx.status.syncBgTasks();
        ctx.status.paintStatusBar();
        if (!info) {
          console.log(theme.dim(`Background task "${taskId}" not found.`));
        } else {
          console.log(theme.dim(`Killed background task ${info.id} (${info.status}).`));
        }
      } else if (sub === "kill-all") {
        await ctx.bgManager.killAll();
        ctx.status.syncBgTasks();
        ctx.status.paintStatusBar();
        console.log(theme.dim("Stopped all background tasks."));
      } else {
        console.log("Usage: /bg [list|output <id> [tailLines]|kill <id>|kill-all]");
      }
      return { kind: "handled" };
    }

    case "/retry": {
      const snap = ctx.getLastTurnSnapshot();
      if (!snap) {
        console.log(theme.dim("Nothing to retry."));
        return { kind: "handled" };
      }
      const sysCount = ctx.systemMessage ? 1 : 0;
      const history = ctx.getMessageHistory();
      const targetLen = Math.max(sysCount, Math.min(history.length, snap.historyLengthBeforeTurn));
      ctx.setMessageHistory(history.slice(0, targetLen));
      ctx.updateContextPct();
      console.log(theme.dim("Retrying last prompt…"));
      return { kind: "retry", prompt: snap.prompt };
    }

    case "/undo": {
      const checkpoints = ctx.checkpointMgr.list();
      const latestFileEdit = [...checkpoints]
        .reverse()
        .find((cp) => cp.type === "file_edit");
      if (!latestFileEdit) {
        console.log(theme.dim("No file edit checkpoints to undo."));
        return { kind: "handled" };
      }
      await handleRewindAction(ctx, latestFileEdit.id, "code");
      return { kind: "handled" };
    }

    case "/context": {
      const history = ctx.getMessageHistory();
      const toolDefs = ctx.toolRuntime.list().map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      const sysTokens =
        history[0]?.role === "system" ? ctx.tokenCounter.countText(history[0].content) : 0;
      const nonSysMessages = history.filter((m) => m.role !== "system");
      const nonSysCount = nonSysMessages.length;
      const msgTokens = ctx.tokenCounter.countMessages(nonSysMessages as unknown as Message[]);
      const toolTokens = ctx.contextBuilder.build({
        systemPrompt: null,
        messages: [],
        toolDefs,
      }).estimatedTokens;
      const totalTokens = ctx.contextBuilder.build({
        systemPrompt: null,
        messages: history as unknown as Message[],
        toolDefs,
      }).estimatedTokens;
      const maxTokens = ctx.getTokenBudget().maxTokens;
      const pct = Math.min(100, Math.round((totalTokens / maxTokens) * 100));
      const remaining = Math.max(0, maxTokens - totalTokens);
      const filled = Math.min(24, Math.max(0, Math.round((pct / 100) * 24)));
      const bar = "█".repeat(filled) + "░".repeat(24 - filled);
      console.log(theme.bold("Context Budget"));
      console.log(`  [${bar}] ${pct}% (${totalTokens} / ${maxTokens} tokens, ${remaining} remaining)`);
      console.log(theme.dim(`  System:   ${sysTokens} tokens`));
      console.log(theme.dim(`  Messages: ${msgTokens} tokens (${nonSysCount} message(s))`));
      console.log(theme.dim(`  Tools:    ${toolTokens} tokens (${toolDefs.length} tool(s))`));
      return { kind: "handled" };
    }

    case "/diff": {
      const rawArgs = parts.slice(1);
      const staged = rawArgs.includes("--staged") || rawArgs.includes("--cached");
      const fileArg = rawArgs.find((a) => !a.startsWith("--"));
      const gitArgs = ["diff"];
      if (staged) gitArgs.push("--cached");
      try {
        if (fileArg) {
          const resolved = ctx.workspaceGuard.validate(fileArg);
          const rel = relative(ctx.workspaceRoot, resolved) || ".";
          gitArgs.push("--", rel);
        }
        const { stdout } = await execFileAsync("git", gitArgs, {
          cwd: ctx.workspaceRoot,
          timeout: 15_000,
          maxBuffer: 2 * 1024 * 1024,
          encoding: "utf-8",
        });
        if (!stdout.trim()) {
          console.log(theme.dim(staged ? "No staged changes." : "No changes."));
        } else {
          console.log(renderUnifiedDiff(stdout, theme, 80));
        }
      } catch (err) {
        ctx.status.emit(
          renderErrorCard(`Diff failed: ${err instanceof Error ? err.message : String(err)}`, theme),
        );
      }
      return { kind: "handled" };
    }

    case "/tasks": {
      console.log(ctx.taskStore.format());
      return { kind: "handled" };
    }

    case "/sessions": {
      const entries = ctx.sessionStore.list({ limit: 20 });
      if (entries.length === 0) {
        console.log(theme.dim("No saved sessions."));
      } else {
        console.log(theme.bold(`Saved sessions (${entries.length}):`));
        for (const e of entries) {
          const title = e.title.length > 48 ? e.title.slice(0, 47) + "…" : e.title;
          console.log(
            `  ${theme.bold(e.id)}  ${e.turnCount} turn(s)  $${e.costUsd.toFixed(6)}  ${title}  ${theme.dim(e.updatedAt)}`,
          );
        }
      }
      return { kind: "handled" };
    }

    case "/resume": {
      const targetId = parts[1];
      if (!targetId) {
        console.log("Usage: /resume <session-id>");
      } else {
        let loaded: SavedSession | null = null;
        let loadFailed = false;
        try {
          loaded = ctx.sessionStore.load(targetId);
        } catch (err) {
          loadFailed = true;
          ctx.status.emit(
            renderErrorCard(
              `Resume failed: ${err instanceof Error ? err.message : String(err)}`,
              theme,
            ),
          );
        }
        if (!loadFailed && !loaded) {
          console.log(theme.dim(`Session "${targetId}" not found.`));
        } else if (loaded) {
          ctx.setActiveSessionId(loaded.id);
          ctx.setActiveSessionCreatedAt(loaded.createdAt);
          ctx.setTurnCount(loaded.turnCount);
          ctx.getTokenBudget().reset();
          ctx.taskStore.replace([]);
          ctx.seenRuleSources.clear();
          ctx.setLastCollapsedToolOutput(null);
          ctx.setLastTurnSnapshot(null);
          const nextHistory =
            loaded.messages.length > 0
              ? ctx.systemMessage && loaded.messages[0]?.role !== "system"
                ? [{ ...ctx.systemMessage }, ...loaded.messages]
                : [...loaded.messages]
              : ctx.systemMessage
                ? [{ ...ctx.systemMessage }]
                : [];
          ctx.setMessageHistory(nextHistory);
          ctx.updateContextPct();
          console.log(theme.dim(`Resumed session ${loaded.id} (${loaded.turnCount} turn(s)).`));
        }
      }
      return { kind: "handled" };
    }

    case "/export": {
      const history = ctx.getMessageHistory();
      const firstUser = history.find((m) => m.role === "user");
      const snapshot: SavedSession = {
        id: ctx.getActiveSessionId(),
        title: firstUser?.content
          ? firstUser.content.replace(/\s+/g, " ").trim().slice(0, 60)
          : ctx.getActiveSessionId(),
        workspaceRoot: ctx.workspaceRoot,
        provider: ctx.providerKind,
        model: ctx.getModelName(),
        createdAt: ctx.getActiveSessionCreatedAt(),
        updatedAt: new Date().toISOString(),
        turnCount: ctx.getTurnCount(),
        costUsd: ctx.usageTracker.getSessionCost().total_cost,
        messages: history,
      };
      const targetPath = parts[1];
      if (!targetPath) {
        console.log(ctx.sessionStore.formatMarkdown(snapshot));
      } else {
        try {
          const resolved = ctx.workspaceGuard.validate(targetPath);
          mkdirSync(dirname(resolved), { recursive: true });
          const content = resolved.toLowerCase().endsWith(".json")
            ? JSON.stringify(snapshot, null, 2) + "\n"
            : ctx.sessionStore.formatMarkdown(snapshot);
          writeFileSync(resolved, content, "utf-8");
          console.log(theme.dim(`Exported session to ${resolved}`));
        } catch (err) {
          ctx.status.emit(
            renderErrorCard(
              `Export failed: ${err instanceof Error ? err.message : String(err)}`,
              theme,
            ),
          );
        }
      }
      return { kind: "handled" };
    }

    case "/init": {
      const force = parts.includes("--force");
      const res = scaffoldWorkspace(ctx.workspaceRoot, force);
      if (res.created.length > 0) {
        console.log(theme.dim(`Created:\n${res.created.map((p) => `  + ${p}`).join("\n")}`));
      }
      if (res.skipped.length > 0) {
        console.log(
          theme.dim(
            `Skipped (already exists; pass --force to overwrite):\n${res.skipped.map((p) => `  = ${p}`).join("\n")}`,
          ),
        );
      }
      return { kind: "handled" };
    }

    case "/theme": {
      const preset = parts[1];
      if (!preset) {
        console.log(
          theme.dim(`Theme: ${getActiveThemeName()} (options: ${VALID_THEME_PRESETS.join(", ")})`),
        );
      } else if (isThemePreset(preset)) {
        const applied = setActiveTheme(preset);
        console.log(theme.dim(`Theme switched to: ${applied}`));
      } else {
        console.log(`Usage: /theme [${VALID_THEME_PRESETS.join("|")}]`);
      }
      return { kind: "handled" };
    }

    case "/compact": {
      const strat = parts[1];
      if (strat && strat !== "truncate" && strat !== "summarize") {
        console.log("Usage: /compact [truncate|summarize]");
      } else {
        await runManualCompaction(ctx, strat as CompactionStrategy | undefined);
      }
      return { kind: "handled" };
    }

    case "/expand": {
      const collapsed = ctx.getLastCollapsedToolOutput();
      if (!collapsed) {
        console.log(theme.dim("No collapsed tool output available."));
      } else {
        console.log(theme.bold(`── Full output: ${collapsed.toolName} ──`));
        console.log(sanitize(collapsed.output));
      }
      return { kind: "handled" };
    }

    case "/mode": {
      const strategy = parts[1];
      if (strategy === "interactive") {
        ctx.config.nonInteractive = undefined;
        ctx.setPermissionPolicy(undefined);
        ctx.syncApprovalMode();
        ctx.status.paintStatusBar();
        console.log(theme.dim("Permission mode: interactive"));
      } else if (
        strategy === "auto-approve" ||
        strategy === "auto-deny" ||
        strategy === "risk-threshold"
      ) {
        ctx.config.nonInteractive = strategy;
        ctx.setPermissionPolicy({
          strategy,
          riskThreshold: ctx.config.riskThreshold ?? RiskLevel.MEDIUM,
        });
        ctx.syncApprovalMode();
        ctx.status.paintStatusBar();
        console.log(theme.dim(`Permission mode: ${strategy}`));
      } else {
        console.log("Usage: /mode <interactive|auto-approve|auto-deny|risk-threshold>");
      }
      return { kind: "handled" };
    }

    case "/rewind": {
      if (parts[1] && parts[2]) {
        await handleRewindAction(ctx, parts[1], parts[2]);
        return { kind: "handled" };
      }
      const checkpoints = ctx.checkpointMgr.list();
      if (checkpoints.length === 0) {
        console.log(theme.dim("No checkpoints available."));
        return { kind: "handled" };
      }
      const W = 60;
      console.log(theme.accent(`╭─ Rewind ${"─".repeat(W - 11)}╮`));
      for (let i = checkpoints.length - 1; i >= 0; i--) {
        const cp = checkpoints[i]!;
        const marker = i === checkpoints.length - 1 ? ">" : " ";
        const id = cp.id.padEnd(10);
        const desc =
          cp.description.length > 30 ? cp.description.slice(0, 29) + "…" : cp.description.padEnd(30);
        const time = new Date(cp.timestamp).toLocaleTimeString();
        const rowBody = ` ${marker} ${theme.bold(id)} ${desc} ${theme.dim(time)} `;
        console.log(theme.accent("│") + padVis(rowBody, W - 2) + theme.accent("│"));
      }
      console.log(theme.accent(`╰${"─".repeat(W - 2)}╯`));
      console.log("");
      console.log("Select action:");
      console.log("  1. Restore code and conversation");
      console.log("  2. Restore conversation only");
      console.log("  3. Restore code only");
      console.log("  4. Summarize from here");
      console.log("  5. Summarize up to here");
      console.log("  6. Cancel");
      console.log("");
      console.log(theme.dim("Usage: /rewind <checkpoint-id> <1-6>"));
      return { kind: "handled" };
    }

    case "/checkpoint": {
      const subcmd = parts[1];
      if (subcmd === "list" || !subcmd) {
        const checkpoints = ctx.checkpointMgr.list();
        if (checkpoints.length === 0) {
          console.log(theme.dim("No checkpoints."));
        } else {
          console.log(theme.bold(`Checkpoints (${checkpoints.length}):`));
          for (const cp of checkpoints) {
            const time = new Date(cp.timestamp).toLocaleTimeString();
            console.log(
              `  ${theme.bold(cp.id)} [${cp.type}] ${cp.description} ${theme.dim(time)} (${cp.fileCount} files)`,
            );
          }
        }
      } else if (subcmd === "restore" && parts[2]) {
        await handleRewindAction(ctx, parts[2], parts[3] ?? "code+conversation");
      } else if (subcmd === "git") {
        const gitAction = (parts[2] ?? "stash") as "stash" | "commit";
        if (gitAction !== "stash" && gitAction !== "commit") {
          console.log("Usage: /checkpoint git [stash|commit] [message]");
        } else {
          const msg = parts.slice(3).join(" ").trim() || undefined;
          const gitRes = await ctx.checkpointMgr.gitCheckpoint(gitAction, msg);
          if (gitRes.success) {
            console.log(theme.dim(`Git checkpoint (${gitAction}): ${gitRes.output || "ok"}`));
          } else {
            ctx.status.emit(renderErrorCard(`Git checkpoint failed: ${gitRes.output}`, theme));
          }
        }
      } else if (subcmd === "clean") {
        const removed = ctx.checkpointMgr.clean();
        await ctx.journal.append({
          type: "checkpoint:clean",
          runId: ctx.runId,
          removed,
          timestamp: Date.now(),
        });
        console.log(theme.dim(`Cleaned ${removed} expired checkpoint(s).`));
      } else {
        console.log(
          "Usage: /checkpoint [list|restore <id> [action]|git [stash|commit] [msg]|clean]",
        );
      }
      return { kind: "handled" };
    }

    default:
      return { kind: "unhandled" };
  }
}

export async function handleShellEscape(
  ctx: ReplCommandContext,
  trimmed: string,
): Promise<void> {
  const shellCmd = trimmed.slice(1).trim();
  if (!shellCmd) {
    console.log("Usage: !<command>");
    return;
  }
  if (ctx.config.noBash) {
    console.log(theme.dim("Shell escape (!) is disabled when --no-bash is active."));
    return;
  }
  try {
    const rawOut = await ctx.shellEscapeTool.execute({ command: shellCmd });
    if (rawOut.startsWith("Error:")) {
      ctx.status.emit(renderErrorCard(rawOut, theme));
    } else {
      const parsed = JSON.parse(rawOut) as {
        stdout?: string;
        stderr?: string;
        exitCode?: number | null;
        timedOut?: boolean;
        warnings?: string[];
      };
      if (parsed.warnings && parsed.warnings.length > 0) {
        for (const w of parsed.warnings) {
          ctx.status.emit(renderSystemNotice(w, theme));
        }
      }
      if (parsed.stdout) {
        process.stdout.write(sanitize(parsed.stdout) + (parsed.stdout.endsWith("\n") ? "" : "\n"));
      }
      if (parsed.stderr) {
        console.log(theme.warning(sanitize(parsed.stderr).trimEnd()));
      }
      if (parsed.timedOut) {
        ctx.status.emit(renderSystemNotice("Command timed out.", theme));
      } else if (typeof parsed.exitCode === "number" && parsed.exitCode !== 0) {
        console.log(theme.dim(`(exit code ${parsed.exitCode})`));
      }
    }
  } catch (err) {
    ctx.status.emit(
      renderErrorCard(
        `Shell command failed: ${err instanceof Error ? err.message : String(err)}`,
        theme,
      ),
    );
  }
}
