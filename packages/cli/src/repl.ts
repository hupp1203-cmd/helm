import * as readline from "node:readline";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  JsonlJournal,
  TokenBudget,
  type PermissionPolicy,
  type Tool,
  type Message,
} from "@helm/core";
import {
  Compaction,
  ContextBuilder,
  type BackgroundTaskManager,
  type MessageRecord,
} from "@helm/runtime";
import { McpRegistry } from "@helm/mcp";
import { PluginLoader } from "@helm/plugin";
import { parseSkillInput } from "@helm/skill";
import { HookRuntime, type HookEvent } from "@helm/hooks";
import { TelemetryManager, loadTelemetryConfig } from "@helm/telemetry";
import { UsageTracker } from "@helm/usage";
import { CheckpointManager, type FileSnapshot } from "@helm/checkpoint";
import { BRACKETED_PASTE_OFF } from "./paste.js";
import { theme, setActiveTheme } from "./theme.js";
import { InputFrame } from "./input-frame.js";
import { TurnStateMachine } from "./state-machine.js";
import { renderSystemNotice } from "./transcript.js";
import { SessionStore } from "./session-store.js";
import { createTokenCounter } from "./provider-factory.js";
import { createStatusController, hr } from "./repl-ui.js";
import { createMenuController } from "./repl-menu.js";
import { createStreamAndJournalController } from "./repl-journal.js";
import {
  handleDirectSlashCommand,
  handleShellEscape,
  type LastTurnSnapshot,
  type ReplCommandContext,
} from "./repl-commands.js";
import { executeAgentTurn, type ReplTurnContext } from "./repl-turn.js";
import { createApprovalHandler, type PendingApproval } from "./repl-approval.js";
import { attachReplInput, type ReplInputController } from "./repl-input.js";
import {
  bootstrapPermissionsAndTools,
  buildInitialSystemMessage,
  buildWelcomeBoxOpts,
  connectMcpAndPlugins,
  loadInitialResumedSession,
  registerReplSkills,
  runSessionStartHook,
} from "./repl-setup.js";
import type { BudgetMode, ReplConfig, ReplProviderKind } from "./repl-types.js";

// Re-export public types to maintain 100% backward compatibility
export type { ReplConfig, ReplProviderKind, McpServerFlag } from "./repl-types.js";

const HELM_HISTORY_FILE = join(homedir(), ".helm_history");

export async function startRepl(config: ReplConfig): Promise<void> {
  if (config.themePreset) {
    setActiveTheme(config.themePreset);
  }

  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const runId = `repl-${Date.now()}`;
  const journalPath = join(tmpdir(), `helm-${runId}.jsonl`);
  const workspaceRoot = resolve(config.workspaceRoot ?? process.cwd());
  const providerKind: ReplProviderKind =
    config.providerKind ?? (config.providerName.includes("deepseek") ? "deepseek" : "scripted");
  let modelName = config.model ?? config.providerName;
  let rawModelName = config.rawModel ?? modelName;
  let activeMaxTokens: number | undefined = config.getMaxTokens?.() ?? config.maxTokens;
  let showThinking = config.showThinking ?? false;
  let planMode = false;
  const budgetMode: BudgetMode = config.budgetMode ?? "context-window";
  const sessionStore = new SessionStore(config.sessionsDir);
  let activeSessionId = runId;
  let activeSessionCreatedAt = new Date().toISOString();

  const journal = new JsonlJournal(journalPath);
  await journal.open();

  const mcpRegistry = new McpRegistry(journal, runId);
  const pluginLoader = new PluginLoader({ journal, runId });
  const telemetryConfig = loadTelemetryConfig();
  if (config.noTelemetry) telemetryConfig.enabled = false;
  if (config.telemetryVerbose) telemetryConfig.verbose = true;
  const telemetry = new TelemetryManager(telemetryConfig);

  let journalClosed = false;
  const closeJournalSafely = async (): Promise<void> => {
    if (journalClosed) return;
    journalClosed = true;
    await journal.close().catch(() => {});
  };

  let bgManager: BackgroundTaskManager | undefined;
  const status = createStatusController(() => bgManager?.runningCount() ?? 0);

  let rl!: readline.Interface;
  let frame!: InputFrame;
  let inputCtrl: ReplInputController | undefined;
  let mcpConnected = false;
  let pluginsLoaded = false;

  try {
    const sm = new TurnStateMachine();
    telemetry.startSession(runId, modelName, providerKind);
    const usageTracker = new UsageTracker(providerKind, modelName, {
      enabled: true,
      budgetConfig: {
        session_limit: config.budgetSession,
        daily_limit: config.budgetDaily,
        monthly_limit: config.budgetMonthly,
        warning_threshold: config.budgetWarning ?? 0.8,
      },
    });
    let streamJournalRef: ReturnType<typeof createStreamAndJournalController> | null = null;
    config.setOnFallback?.((info) => {
      status.emit(theme.warning(`⚠ Provider fallback: ${info.from} → ${info.to} (${info.reason})`));
    });

    const bootstrapped = bootstrapPermissionsAndTools({
      config,
      runId,
      journalPath,
      workspaceRoot,
      onSubagentEvent: (ev) => { streamJournalRef?.handleSubagentEvent(ev); },
      resolveSubagentUsageMeta: (usage) => {
        const activeMeta = config.getActiveProviderMeta?.() ?? {
          provider: providerKind,
          model: modelName,
        };
        const deltaCost = usageTracker.recordTokens(
          {
            input_tokens: usage.inputTokens,
            cached_tokens: usage.cachedTokens ?? 0,
            cache_creation_tokens: usage.cacheCreationTokens ?? 0,
            output_tokens: usage.outputTokens,
            reasoning_tokens: usage.reasoningTokens ?? 0,
          },
          activeMeta,
        );
        status.state.cost = usageTracker.getSessionCost().total_cost;
        return {
          provider: activeMeta.provider,
          model: activeMeta.model,
          costUsd: deltaCost.total_cost,
        };
      },
    });
    const { permissionRuntime, toolRuntime, workspaceGuard, taskStore, shellEscapeTool } =
      bootstrapped;
    let permissionPolicy: PermissionPolicy | undefined = bootstrapped.permissionPolicy;
    bgManager = bootstrapped.bgManager;

    await connectMcpAndPlugins({
      config,
      mcpRegistry,
      pluginLoader,
      toolRuntime,
      status,
      onMcpConnected: () => { mcpConnected = true; },
      onPluginsLoaded: () => { pluginsLoaded = true; },
    });

    // ── Session mutable state ─────────────────────────────────────────────
    let replClosing = false;
    let messageHistory: MessageRecord[] = [];
    let turnCount = 0;
    let hookRuntimeRef: HookRuntime | null = null;
    let lastCollapsedToolOutput: { toolName: string; output: string } | null = null;
    let lastTurnSnapshot: LastTurnSnapshot | null = null;
    let activeTurnController: AbortController | null = null;
    let activeTurnPromise: Promise<void> | null = null;
    let pendingApproval: PendingApproval | null = null;
    const preEditSnapshots = new Map<string, FileSnapshot[]>();
    const activeToolSpans = new Map<string, string>();
    const seenRuleSources = new Set<string>();
    const historyLines: string[] = [];

    const approvalHandler = createApprovalHandler({
      isTTY,
      isClosing: () => replClosing,
      status,
      sm,
      permissionRuntime,
      workspaceGuard,
      workspaceRoot,
      getActiveTurnController: () => activeTurnController,
      setPendingApproval: (pending) => { pendingApproval = pending; },
    });

    const syncApprovalMode = (): void => {
      toolRuntime.setPermissionPolicy(permissionPolicy);
      toolRuntime.setApprovalHandler(!permissionPolicy && isTTY ? approvalHandler : undefined);
      status.state.mode = planMode ? "plan" : (permissionPolicy?.strategy ?? "interactive");
    };
    syncApprovalMode();

    // ── Context, prompt & skills ──────────────────────────────────────────
    const tokenCounter = await createTokenCounter(providerKind);
    const contextBuilder = new ContextBuilder(tokenCounter);
    let tokenBudget = new TokenBudget(config.tokenBudgetMax ?? 128_000);
    let compaction: Compaction | undefined;

    const { systemMessage: SYSTEM_MESSAGE, memoryStore } = await buildInitialSystemMessage({
      config,
      providerKind,
      modelName,
      workspaceRoot,
      runId,
      toolCount: toolRuntime.getToolNames().length,
      mcpInstructions: mcpRegistry.instructions(),
      journal,
    });
    messageHistory = SYSTEM_MESSAGE ? [{ ...SYSTEM_MESSAGE }] : [];

    const skillRegistry = await registerReplSkills({
      config,
      runId,
      journal,
      journalPath,
      workspaceRoot,
      toolRuntime,
      pluginLoader,
      usageTracker,
      memoryStore,
      status,
      getHookRuntime: () => hookRuntimeRef,
      getMessageCount: () => messageHistory.length,
      getTurnCount: () => turnCount,
      getPromptHistory: (limit = 20) => historyLines.slice(-limit),
      clearMessages: () => {
        const count = messageHistory.length;
        messageHistory = SYSTEM_MESSAGE ? [{ ...SYSTEM_MESSAGE }] : [];
        turnCount = 0;
        activeSessionId = `repl-${Date.now()}`;
        activeSessionCreatedAt = new Date().toISOString();
        tokenBudget.reset();
        taskStore.replace([]);
        seenRuleSources.clear();
        lastCollapsedToolOutput = null;
        lastTurnSnapshot = null;
        status.state.contextPct = 0;
        return Math.max(0, count - (SYSTEM_MESSAGE ? 1 : 0));
      },
      close: () => { replClosing = true; },
    });

    const saveCurrentSession = (): void => {
      if (turnCount <= 0) return;
      try {
        const firstUser = messageHistory.find((m) => m.role === "user");
        const title = firstUser?.content
          ? firstUser.content.replace(/\s+/g, " ").trim().slice(0, 60)
          : activeSessionId;
        sessionStore.save({
          id: activeSessionId,
          title,
          workspaceRoot,
          provider: providerKind,
          model: modelName,
          createdAt: activeSessionCreatedAt,
          updatedAt: new Date().toISOString(),
          turnCount,
          costUsd: usageTracker.getSessionCost().total_cost,
          messages: messageHistory,
        });
      } catch {
        // Non-fatal
      }
    };

    const resumed = loadInitialResumedSession({
      config,
      sessionStore,
      workspaceRoot,
      systemMessage: SYSTEM_MESSAGE,
      status,
    });
    if (resumed) {
      activeSessionId = resumed.session.id;
      activeSessionCreatedAt = resumed.session.createdAt;
      turnCount = resumed.session.turnCount;
      messageHistory = resumed.messages;
      tokenBudget.reset();
      taskStore.replace([]);
      seenRuleSources.clear();
      lastCollapsedToolOutput = null;
      lastTurnSnapshot = null;
    }

    // ── Streaming, Journal, Hooks, Checkpoints & Compaction ───────────────
    const streamJournal = createStreamAndJournalController({
      journal,
      streamingBus: config.streamingBus,
      status,
      getTurnCount: () => turnCount,
      getShowThinking: () => showThinking,
      isTurnAborted: () => Boolean(activeTurnController?.signal.aborted),
      isJournalClosed: () => journalClosed,
      rootRunId: runId,
      isTTY,
      enableToolStream: !config.noToolStream,
    });
    streamJournalRef = streamJournal;

    const hookRuntime = new HookRuntime({
      projectRoot: workspaceRoot,
      sessionId: runId,
      cwd: workspaceRoot,
      bypassTrust: config.bypassHookTrust ?? false,
      disabledEvents: new Set((config.disableHook ?? []) as HookEvent[]),
      disabled: config.noHooks ?? false,
    });
    hookRuntimeRef = hookRuntime;

    const checkpointMgr = new CheckpointManager({
      sessionId: runId,
      checkpointDir: config.checkpointDir,
      retentionDays: config.checkpointRetention,
      enabled: !config.noCheckpoint,
      workspaceRoot,
    });

    const sessionStartCp = checkpointMgr.createSessionStart(0);
    if (sessionStartCp) {
      await journal.append({
        type: "checkpoint:create",
        runId,
        checkpointId: sessionStartCp.id,
        checkpointType: "session_start",
        files: [],
        conversationIndex: 0,
        timestamp: Date.now(),
      });
    }
    if (config.gitCheckpoint) {
      status.emit(
        renderSystemNotice(
          "Git checkpoints enabled (use /checkpoint git [stash|commit] [msg])",
          theme,
        ),
      );
    }

    status.state.model = modelName;
    status.state.mode = planMode ? "plan" : (permissionPolicy?.strategy ?? "interactive");
    status.state.contextPct = 0;
    status.state.cost = null;

    await runSessionStartHook({
      hookRuntime,
      telemetry,
      journal,
      runId,
      systemMessage: SYSTEM_MESSAGE,
      messageHistory,
    });

    if (config.compaction) {
      compaction = new Compaction({
        strategy: config.compaction,
        provider: config.provider,
        tokenCounter,
        keepRecentTurns: config.compactionKeepTurns,
        systemPrompt: SYSTEM_MESSAGE?.content ?? null,
        pruneStaleToolOutputs: true,
      });
    }

    // ── History, Readline, Menu & Contexts ────────────────────────────────
    try {
      if (existsSync(HELM_HISTORY_FILE)) {
        historyLines.push(
          ...readFileSync(HELM_HISTORY_FILE, "utf-8")
            .split("\n")
            .filter((l) => l.trim()),
        );
      }
    } catch {
      // Non-fatal
    }

    rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: isTTY,
      history: [...historyLines].reverse(),
      historySize: 500,
      escapeCodeTimeout: 50,
    });
    frame = new InputFrame(theme);
    const menu = createMenuController({
      isTTY,
      rl,
      frame,
      skillRegistry,
      isClosing: () => replClosing,
    });

    const updateContextPct = (): void => {
      const estimated = contextBuilder.build({
        systemPrompt: null,
        messages: messageHistory as unknown as Message[],
        toolDefs: toolRuntime.list().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      }).estimatedTokens;
      tokenBudget.setUsed(estimated);
      status.state.contextPct = Math.min(100, Math.round((estimated / tokenBudget.maxTokens) * 100));
    };
    if (messageHistory.length > (SYSTEM_MESSAGE ? 1 : 0)) {
      updateContextPct();
    }

    const makeSkillContext = () => {
      const tools = new Map<string, Tool>();
      for (const t of toolRuntime.list()) tools.set(t.name, t);
      return {
        tools,
        messages: messageHistory as unknown as Message[],
        addMessage: (msg: Message) => { messageHistory.push(msg as MessageRecord); },
        runId,
      };
    };

    const cmdCtx: ReplCommandContext = {
      config, isTTY, runId, workspaceRoot, providerKind, budgetMode,
      systemMessage: SYSTEM_MESSAGE, journal, toolRuntime, workspaceGuard,
      taskStore, shellEscapeTool, bgManager, sessionStore, usageTracker,
      tokenCounter, contextBuilder, checkpointMgr, status, menu, rl, seenRuleSources,
      getModelName: () => modelName,
      setModelName: (name) => { modelName = name; },
      getRawModelName: () => rawModelName,
      setRawModelName: (name) => { rawModelName = name; },
      getActiveMaxTokens: () => activeMaxTokens,
      setActiveMaxTokens: (n) => { activeMaxTokens = n; },
      getShowThinking: () => showThinking,
      setShowThinking: (v) => { showThinking = v; },
      getPlanMode: () => planMode,
      setPlanMode: (v) => { planMode = v; },
      getPermissionPolicy: () => permissionPolicy,
      setPermissionPolicy: (p) => { permissionPolicy = p; },
      syncApprovalMode,
      getTokenBudget: () => tokenBudget,
      setTokenBudgetMax: (max) => { tokenBudget = new TokenBudget(max); },
      getMessageHistory: () => messageHistory,
      setMessageHistory: (msgs) => { messageHistory = msgs; },
      getTurnCount: () => turnCount,
      setTurnCount: (n) => { turnCount = n; },
      getActiveSessionId: () => activeSessionId,
      setActiveSessionId: (id) => { activeSessionId = id; },
      getActiveSessionCreatedAt: () => activeSessionCreatedAt,
      setActiveSessionCreatedAt: (ts) => { activeSessionCreatedAt = ts; },
      getLastCollapsedToolOutput: () => lastCollapsedToolOutput,
      setLastCollapsedToolOutput: (val) => { lastCollapsedToolOutput = val; },
      getLastTurnSnapshot: () => lastTurnSnapshot,
      setLastTurnSnapshot: (snap) => { lastTurnSnapshot = snap; },
      setReplClosing: (closing) => { replClosing = closing; },
      updateContextPct,
    };

    const turnCtx: ReplTurnContext = {
      config, runId, workspaceRoot, providerKind, budgetMode, journal,
      toolRuntime, workspaceGuard, contextBuilder, hookRuntime, telemetry,
      usageTracker, memoryStore, checkpointMgr, streamingBus: config.streamingBus,
      sm, status, streamJournal, seenRuleSources, preEditSnapshots, activeToolSpans,
      getModelName: () => modelName,
      getActiveMaxTokens: () => activeMaxTokens,
      getPlanMode: () => planMode,
      getTokenBudget: () => tokenBudget,
      getCompaction: () => compaction,
      getMessageHistory: () => messageHistory,
      setMessageHistory: (msgs) => { messageHistory = msgs; },
      getTurnCount: () => turnCount,
      incrementTurnCount: () => ++turnCount,
      setLastCollapsedToolOutput: (val) => { lastCollapsedToolOutput = val; },
      setLastTurnSnapshot: (snap) => { lastTurnSnapshot = snap; },
      setActiveTurnController: (ctrl) => { activeTurnController = ctrl; },
      setActiveTurnPromise: (p) => { activeTurnPromise = p; },
      updateContextPct,
      saveCurrentSession,
    };

    const runAgentInput = async (promptText: string): Promise<void> => {
      if (sm.state !== "idle") {
        sm.enqueue(promptText);
        status.emit(theme.dim("⏳ Queued — waiting for current turn to finish"));
        return;
      }
      const { blockedByHook } = await executeAgentTurn(turnCtx, promptText);
      if (blockedByHook) {
        hr();
        inputCtrl?.reprompt();
        return;
      }
      if (replClosing) return;
      const queued = sm.dequeue();
      if (queued) {
        await processInput(queued);
      } else {
        inputCtrl?.reprompt();
      }
    };

    const processInput = async (input: string): Promise<void> => {
      if (replClosing) return;
      const trimmed = input.trim();
      historyLines.push(trimmed);
      inputCtrl?.dismissWelcome();

      if (trimmed.startsWith("/")) {
        const directRes = await handleDirectSlashCommand(cmdCtx, trimmed);
        if (directRes.kind === "exit" || directRes.kind === "menu") return;
        if (directRes.kind === "handled") {
          hr();
          inputCtrl?.reprompt();
          return;
        }
        if (directRes.kind === "retry") {
          await runAgentInput(directRes.prompt);
          return;
        }
        const parsed = parseSkillInput(trimmed);
        const result = await skillRegistry.execute(parsed.name, parsed.input, makeSkillContext());
        if (result) console.log(result);
        if (replClosing) {
          rl.close();
          return;
        }
        hr();
        inputCtrl?.reprompt();
        return;
      }

      if (trimmed.startsWith("!")) {
        await handleShellEscape(cmdCtx, trimmed);
        hr();
        inputCtrl?.reprompt();
        return;
      }

      await runAgentInput(trimmed);
    };

    inputCtrl = attachReplInput({
      isTTY,
      rl,
      frame,
      menu,
      status,
      sm,
      workspaceRoot,
      workspaceGuard,
      welcomeBoxOpts: buildWelcomeBoxOpts({
        config,
        workspaceRoot,
        journalPath,
        toolCount: toolRuntime.getToolNames().length,
        pluginCount: pluginLoader.count,
        hookRuntime,
        memoryStore,
      }),
      isClosing: () => replClosing,
      setClosing: (closing) => { replClosing = closing; },
      getPendingApproval: () => pendingApproval,
      getActiveTurnController: () => activeTurnController,
      onSubmitInput: processInput,
    });

    return await new Promise<void>((resolveRepl) => {
      let shuttingDown = false;
      const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        replClosing = true;
        if (pendingApproval) pendingApproval.resolve("n");
        if (activeTurnPromise) await activeTurnPromise.catch(() => {});
        status.stopSpinner();
        frame.detach();
        status.stopTimer();
        inputCtrl?.dispose();
        streamJournal.dispose();
        if (isTTY) process.stdout.write(BRACKETED_PASTE_OFF);
        await bgManager?.killAll().catch(() => {});
        try { writeFileSync(HELM_HISTORY_FILE, historyLines.slice(-500).join("\n"), "utf-8"); } catch { /* non-fatal */ }
        try { await hookRuntime.execute("session:end"); } catch { /* non-fatal */ }
        try { saveCurrentSession(); } catch { /* non-fatal */ }
        try { usageTracker.saveSession(); } catch { /* non-fatal */ }
        await mcpRegistry.disconnect().catch(() => {});
        await pluginLoader.destroyAll().catch(() => {});
        telemetry.endSession();
        telemetry.shutdown();
        await closeJournalSafely();
        console.log(theme.dim(`\nJournal → ${journalPath}`));
        resolveRepl();
      };
      rl.on("close", () => {
        const finish = async () => {
          if (!isTTY) await inputCtrl?.getPipedChain().catch(() => {});
          await shutdown();
        };
        void finish();
      });
    });
  } catch (err) {
    status.stopSpinner();
    if (frame) frame.detach();
    status.stopTimer();
    inputCtrl?.dispose();
    if (isTTY) process.stdout.write(BRACKETED_PASTE_OFF);
    await bgManager?.killAll().catch(() => {});
    if (mcpConnected) await mcpRegistry.disconnect().catch(() => {});
    if (pluginsLoaded) await pluginLoader.destroyAll().catch(() => {});
    telemetry.endSession();
    telemetry.shutdown();
    await closeJournalSafely();
    throw err;
  }
}
