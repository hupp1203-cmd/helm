import * as readline from "node:readline";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  JsonlJournal,
  RiskLevel,
  TokenBudget,
  type PermissionPolicy,
  type Tool,
  type Message,
} from "@helm/core";
import {
  BackgroundTaskManager,
  ToolRuntime,
  PermissionRuntime,
  Compaction,
  ContextBuilder,
  SubagentRuntime,
  WorkspaceGuard,
  BashSafety,
  TaskStore,
  createSubagentTool,
  createBashTool,
  registerBackgroundTools,
  registerFileTools,
  registerBashTool,
  registerGitTools,
  registerTaskTools,
  registerWebFetchTool,
  type MessageRecord,
} from "@helm/runtime";
import { McpRegistry, type AnyMcpServerConfig } from "@helm/mcp";
import { PluginLoader } from "@helm/plugin";
import { SkillRegistry, createBuiltinSkills, loadUserSkills, parseSkillInput } from "@helm/skill";
import { PromptBuilder } from "@helm/prompt";
import { HookRuntime, type HookEvent } from "@helm/hooks";
import { TelemetryManager, loadTelemetryConfig } from "@helm/telemetry";
import { UsageTracker } from "@helm/usage";
import { MemoryStore } from "@helm/memory";
import { CheckpointManager, type FileSnapshot } from "@helm/checkpoint";
import {
  PasteBuffer,
  pastePlaceholder,
  expandPastes,
  BRACKETED_PASTE_ON,
  BRACKETED_PASTE_OFF,
} from "./paste.js";
import { theme, setActiveTheme } from "./theme.js";
import { InputFrame, displayWidth } from "./input-frame.js";
import { TurnStateMachine } from "./state-machine.js";
import { renderErrorCard, renderSystemNotice } from "./transcript.js";
import { loadKeybindings, matchesBinding } from "./keybindings.js";
import { openExternalEditor } from "./editor.js";
import { SessionStore, type SavedSession } from "./session-store.js";
import {
  READ_ONLY_BUILTINS,
  getHelmVersion,
  loadJson,
  parseRiskLevelName,
} from "./cli-config.js";
import { createTokenCounter } from "./provider-factory.js";
import {
  createStatusController,
  formatRiskLabel,
  hr,
  renderWelcomeBox,
} from "./repl-ui.js";
import { EXTRA_DIRECT_COMMANDS, createMenuController } from "./repl-menu.js";
import { createStreamAndJournalController } from "./repl-journal.js";
import {
  handleDirectSlashCommand,
  handleShellEscape,
  type LastTurnSnapshot,
  type ReplCommandContext,
} from "./repl-commands.js";
import { executeAgentTurn, type ReplTurnContext } from "./repl-turn.js";
import type {
  BudgetMode,
  McpServerFlag,
  PermRule,
  ReplConfig,
  ReplProviderKind,
  ToolDef,
} from "./repl-types.js";

// Re-export public types to maintain 100% backward compatibility
export type { ReplConfig, ReplProviderKind, McpServerFlag } from "./repl-types.js";

const HELM_HISTORY_FILE = join(homedir(), ".helm_history");

function toMcpServerConfig(flag: McpServerFlag): AnyMcpServerConfig {
  if (flag.transport === "sse" || flag.transport === "streamableHttp") {
    return {
      transport: flag.transport,
      name: flag.name,
      url: flag.url ?? "",
      headers: flag.headers,
      timeoutMs: flag.timeoutMs,
      riskLevel: flag.riskLevel,
    };
  }
  return {
    transport: "stdio",
    name: flag.name,
    command: flag.command ?? "",
    args: flag.args,
    env: flag.env,
    timeoutMs: flag.timeoutMs,
    riskLevel: flag.riskLevel,
  };
}

// ── REPL lifecycle coordinator ─────────────────────────────────────────────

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
  let mcpConnected = false;
  let pluginsLoaded = false;

  try {
    const keybindings = loadKeybindings();
    const sm = new TurnStateMachine();

    // ── Permissions ──────────────────────────────────────────────────────
    const permissionRuntime = new PermissionRuntime();
    let permissionPolicy: PermissionPolicy | undefined;
    if (config.permsPath) {
      const permRules = loadJson<PermRule[]>(config.permsPath);
      for (const rule of permRules) {
        const parsedRisk = parseRiskLevelName(rule.riskLevel);
        if (parsedRisk === null) {
          throw new Error(
            `Invalid permission rule riskLevel "${rule.riskLevel}" for pattern "${rule.pattern}"`,
          );
        }
        if (rule.action === "deny") {
          permissionRuntime.deny({
            pattern: rule.pattern,
            riskLevel: parsedRisk,
            description: rule.description,
          });
        } else {
          permissionRuntime.allow({
            pattern: rule.pattern,
            riskLevel: parsedRisk,
            description: rule.description,
          });
        }
      }
    }
    if (config.nonInteractive) {
      permissionPolicy = { strategy: config.nonInteractive, riskThreshold: config.riskThreshold };
    }

    // ── Tools & background task manager ──────────────────────────────────
    const toolRuntime = new ToolRuntime(permissionRuntime, permissionPolicy, {
      ...(config.toolTimeoutMs !== undefined ? { defaultTimeoutMs: config.toolTimeoutMs } : {}),
    });
    let workspaceGuard: WorkspaceGuard;
    let taskStore = new TaskStore();
    if (config.toolsPath) {
      workspaceGuard = new WorkspaceGuard(workspaceRoot);
      const toolDefs = loadJson<ToolDef[]>(config.toolsPath);
      for (const td of toolDefs) {
        const toolRisk = td.riskLevel ? parseRiskLevelName(td.riskLevel) : undefined;
        if (td.riskLevel && toolRisk === null) {
          throw new Error(`Invalid tool riskLevel "${td.riskLevel}" for tool "${td.name}"`);
        }
        toolRuntime.register({
          name: td.name,
          description: td.description,
          parameters: td.parameters,
          riskLevel: toolRisk ?? undefined,
          async execute(args) {
            return JSON.stringify(Object.entries(args).map(([k, v]) => `${k}=${v}`));
          },
        });
      }
    } else {
      workspaceGuard = registerFileTools(toolRuntime, workspaceRoot);
      if (!config.noBash) {
        bgManager = new BackgroundTaskManager();
        registerBashTool(toolRuntime, workspaceRoot, bgManager);
        registerBackgroundTools(toolRuntime, bgManager);
      }
      if (!config.noGit) {
        registerGitTools(toolRuntime, workspaceRoot, workspaceGuard);
      }
      taskStore = registerTaskTools(toolRuntime);
      if (!config.noWebFetch) {
        registerWebFetchTool(toolRuntime);
      }
      if (!config.permsPath) {
        for (const tool of toolRuntime.list()) {
          if (READ_ONLY_BUILTINS.has(tool.name)) {
            permissionRuntime.allow({
              pattern: tool.name,
              riskLevel: tool.riskLevel ?? RiskLevel.LOW,
              description: `Read-only built-in tool: ${tool.name}`,
            });
          }
        }
      }
    }

    const shellEscapeTool = createBashTool({
      guard: workspaceGuard,
      safety: new BashSafety(workspaceGuard),
      workspaceRoot,
    });

    if (config.subagent) {
      const subagentRuntime = new SubagentRuntime({
        provider: config.provider,
        journalPath,
        toolRuntime,
        permissionRuntime,
        permissionPolicy,
        maxDepth: config.subagentMaxDepth ?? 3,
      });
      toolRuntime.register(createSubagentTool(subagentRuntime, runId, 0));
    }

    // ── MCP Servers ───────────────────────────────────────────────────────
    if (config.mcpServers && config.mcpServers.length > 0) {
      mcpConnected = true;
      const results = await mcpRegistry.connect(config.mcpServers.map(toMcpServerConfig));
      for (const r of results) {
        if (r.status === "failed") {
          status.emit(renderSystemNotice(`MCP server "${r.serverName}" failed: ${r.error}`, theme));
        } else {
          status.emit(renderSystemNotice(`MCP server "${r.serverName}" connected`, theme));
        }
      }
      for (const tool of mcpRegistry.tools()) {
        toolRuntime.replace(tool);
      }
    }

    // ── Plugins ───────────────────────────────────────────────────────────
    pluginsLoaded = true;
    const pluginResults = await pluginLoader.loadAll();
    for (const r of pluginResults) {
      if (r.status === "failed") {
        status.emit(renderSystemNotice(`Plugin "${r.pluginName}" failed: ${r.error}`, theme));
      }
    }
    for (const tool of pluginLoader.getTools()) {
      toolRuntime.replace(tool);
    }

    // ── Session mutable state ─────────────────────────────────────────────
    let replClosing = false;
    let messageHistory: MessageRecord[] = [];
    let turnCount = 0;
    let hookRuntimeRef: HookRuntime | null = null;
    let lastCollapsedToolOutput: { toolName: string; output: string } | null = null;
    let lastTurnSnapshot: LastTurnSnapshot | null = null;
    let activeTurnController: AbortController | null = null;
    let activeTurnPromise: Promise<void> | null = null;
    let pendingApproval: { toolName: string; resolve: (answer: string) => void } | null = null;
    const preEditSnapshots = new Map<string, FileSnapshot[]>();
    const activeToolSpans = new Map<string, string>();
    const seenRuleSources = new Set<string>();

    // Interactive approval handler wired only in TTY interactive mode
    const approvalHandler = async (info: {
      toolName: string;
      args: Record<string, unknown>;
      riskLevel?: RiskLevel;
      reason: string;
    }): Promise<boolean> => {
      if (!isTTY || replClosing) return false;
      status.getSpinner()?.stop();
      if (sm.canSend("waiting_approval")) sm.send("waiting_approval");

      const argsPreviewStr = JSON.stringify(info.args);
      const shortArgs =
        argsPreviewStr.length > 160 ? argsPreviewStr.slice(0, 159) + "…" : argsPreviewStr;
      console.log("");
      console.log(
        theme.warning(
          `⚠ Permission required: ${theme.bold(info.toolName)} [risk: ${formatRiskLabel(info.riskLevel)}]`,
        ),
      );
      console.log(theme.dim(`  Args: ${shortArgs}`));
      console.log(theme.dim(`  Reason: ${info.reason}`));
      process.stdout.write(theme.bold("  Approve? [y/N/a(lways)]: "));

      const answer = await new Promise<string>((resolveAnswer) => {
        const onAbort = () => {
          pendingApproval = null;
          resolveAnswer("n");
        };
        if (activeTurnController?.signal.aborted) {
          onAbort();
          return;
        }
        activeTurnController?.signal.addEventListener("abort", onAbort, { once: true });
        pendingApproval = {
          toolName: info.toolName,
          resolve: (val: string) => {
            activeTurnController?.signal.removeEventListener("abort", onAbort);
            pendingApproval = null;
            resolveAnswer(val);
          },
        };
      });

      if (sm.canSend("running")) sm.send("running");
      const normalized = answer.trim().toLowerCase();
      if (normalized === "a" || normalized === "always") {
        permissionRuntime.allow({
          pattern: info.toolName,
          riskLevel: info.riskLevel ?? RiskLevel.MEDIUM,
          description: "Approved for session via prompt",
        });
        console.log(theme.success(`  ✓ Allowed "${info.toolName}" for this session.`));
        return true;
      }
      if (normalized === "y" || normalized === "yes") {
        console.log(theme.success(`  ✓ Allowed "${info.toolName}" once.`));
        return true;
      }
      console.log(theme.dim(`  ⊘ Denied "${info.toolName}".`));
      return false;
    };

    const syncApprovalMode = (): void => {
      toolRuntime.setPermissionPolicy(permissionPolicy);
      if (!permissionPolicy && isTTY) {
        toolRuntime.setApprovalHandler(approvalHandler);
      } else {
        toolRuntime.setApprovalHandler(undefined);
      }
      status.state.mode = planMode ? "plan" : (permissionPolicy?.strategy ?? "interactive");
    };
    syncApprovalMode();

    // ── Telemetry & Usage Tracker ─────────────────────────────────────────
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

    // ── Token Counter, ContextBuilder & Compaction ────────────────────────
    const tokenCounter = await createTokenCounter(providerKind);
    const contextBuilder = new ContextBuilder(tokenCounter);
    let tokenBudget = new TokenBudget(config.tokenBudgetMax ?? 128_000);
    let compaction: Compaction | undefined;

    // ── Memory Store ──────────────────────────────────────────────────────
    const memoryStore = config.noMemory
      ? undefined
      : new MemoryStore({ projectDir: join(workspaceRoot, ".helm", "memory") });

    // ── Build System Prompt ───────────────────────────────────────────────
    const mcpInstructions = mcpRegistry.instructions();
    const promptBuilder = PromptBuilder.create()
      .withProvider(providerKind)
      .registerBuiltins({
        agentName: "Helm",
        providerName: config.providerName,
        modelName,
        toolCount: toolRuntime.getToolNames().length,
        mcpInstructions: mcpInstructions || undefined,
      })
      .loadVarsFiles();

    if (config.promptFile) promptBuilder.useTemplateFile(config.promptFile);
    if (config.promptVars && Object.keys(config.promptVars).length > 0) {
      promptBuilder.setVariables(config.promptVars);
    }
    if (config.outputStyle) promptBuilder.applyOutputStyle(config.outputStyle);
    if (config.appendPrompt) promptBuilder.append(config.appendPrompt);
    if (config.systemPrompt !== undefined) promptBuilder.setSystemPromptOverride(config.systemPrompt);

    const builtPrompt = promptBuilder.build();
    const SYSTEM_MESSAGE: MessageRecord | null = builtPrompt.content
      ? { role: "system", content: builtPrompt.content }
      : null;

    const rebuildCompaction = (): void => {
      if (!config.compaction) {
        compaction = undefined;
        return;
      }
      compaction = new Compaction({
        strategy: config.compaction,
        provider: config.provider,
        tokenCounter,
        keepRecentTurns: config.compactionKeepTurns,
        systemPrompt: SYSTEM_MESSAGE?.content ?? null,
      });
    };

    // Load memory and inject into system prompt
    if (memoryStore && SYSTEM_MESSAGE) {
      const memResult = memoryStore.load();
      for (const entry of memResult.instructions) {
        await journal.append({
          type: "memory:load",
          runId,
          source: entry.source,
          scope: entry.scope === "session" ? "project" : entry.scope,
          lines: entry.content.split("\n").length,
          timestamp: Date.now(),
        });
      }
      for (const entry of memResult.auto) {
        await journal.append({
          type: "memory:load",
          runId,
          source: entry.source,
          scope: "project",
          lines: entry.content.split("\n").length,
          timestamp: Date.now(),
        });
      }

      const instructionText = memoryStore.getInstructionText();
      const autoText = memoryStore.getAutoText();
      const memoryParts: string[] = [];
      if (instructionText) memoryParts.push(instructionText);
      if (autoText) memoryParts.push("## Auto Memory\n\n" + autoText);
      if (memoryParts.length > 0) {
        SYSTEM_MESSAGE.content += "\n\n" + memoryParts.join("\n\n");
      }
    }

    messageHistory = SYSTEM_MESSAGE ? [{ ...SYSTEM_MESSAGE }] : [];

    // ── Skills ────────────────────────────────────────────────────────────
    const skillRegistry = new SkillRegistry({ journal, runId });

    const builtinSkills = createBuiltinSkills({
      getToolNames: () => toolRuntime.getToolNames(),
      getMessageCount: () => messageHistory.length,
      getTurnCount: () => turnCount,
      providerName: config.providerName,
      journalPath,
      getPlugins: () =>
        pluginLoader.getLoadedPlugins().map((p) => ({
          name: p.name,
          version: p.version,
          toolCount: p.tools.length,
        })),
      getHooks: () => {
        if (!hookRuntimeRef) return { rules: [], bypassTrust: false, disabled: true };
        const hookConfig = hookRuntimeRef.getConfig();
        const rules: Array<{ event: string; matcher: string; command: string }> = [];
        for (const [event, eventRules] of Object.entries(hookConfig.hooks)) {
          if (!eventRules) continue;
          for (const rule of eventRules) {
            for (const handler of rule.handlers) {
              rules.push({ event, matcher: rule.matcher ?? "*", command: handler.command });
            }
          }
        }
        return {
          rules,
          bypassTrust: config.bypassHookTrust ?? false,
          disabled: config.noHooks ?? false,
        };
      },
      trustHook: (command: string) => {
        hookRuntimeRef?.getTrust().trust(command, workspaceRoot);
      },
      untrustHook: (command: string) => {
        return hookRuntimeRef?.getTrust().untrust(command, workspaceRoot) ?? false;
      },
      extraCommands: EXTRA_DIRECT_COMMANDS,
      getUsageStatus: () => ({
        session: usageTracker.formatSessionStatus(),
        daily: usageTracker.formatDailyStatus(),
      }),
      getCostBreakdown: () => usageTracker.formatCostBreakdown(),
      getTokenUsage: () => {
        const t = usageTracker.getSessionTokens();
        if (
          t.input_tokens === 0 &&
          t.output_tokens === 0 &&
          t.cached_tokens === 0 &&
          t.reasoning_tokens === 0
        ) {
          return undefined;
        }
        return {
          inputTokens: t.input_tokens,
          outputTokens: t.output_tokens,
          cachedTokens: t.cached_tokens,
          reasoningTokens: t.reasoning_tokens,
        };
      },
      getMemoryStore: () => memoryStore,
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
      close: () => {
        replClosing = true;
      },
      registry: skillRegistry,
      getStreamingBus: () => config.streamingBus,
    });
    for (const skill of builtinSkills) skillRegistry.register(skill);

    for (const plugin of pluginLoader.getLoadedPlugins()) {
      if (plugin.module?.skills) {
        for (const ps of plugin.module.skills) {
          skillRegistry.register({
            name: ps.name,
            description: ps.description ?? `Plugin skill: ${ps.name}`,
            handler: async (input: string) => ps.handler({ input, config: {} }),
          });
        }
      }
    }

    const userSkillEntries = await loadUserSkills();
    for (const entry of userSkillEntries) {
      if (entry.skill) {
        skillRegistry.register(entry.skill);
      } else if (entry.result.status === "failed") {
        status.emit(
          renderSystemNotice(
            `Skill file "${entry.result.skillName}" failed: ${entry.result.error}`,
            theme,
          ),
        );
      }
    }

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

    if (config.resumeSessionId || config.continueSession) {
      let loaded: SavedSession | null = null;
      try {
        loaded = config.resumeSessionId
          ? sessionStore.load(config.resumeSessionId)
          : sessionStore.latest(workspaceRoot);
      } catch (err) {
        status.emit(
          renderErrorCard(
            `Failed to resume session: ${err instanceof Error ? err.message : String(err)}`,
            theme,
          ),
        );
      }
      if (loaded) {
        activeSessionId = loaded.id;
        activeSessionCreatedAt = loaded.createdAt;
        turnCount = loaded.turnCount;
        tokenBudget.reset();
        taskStore.replace([]);
        seenRuleSources.clear();
        lastCollapsedToolOutput = null;
        lastTurnSnapshot = null;
        if (loaded.messages.length > 0) {
          messageHistory =
            SYSTEM_MESSAGE && loaded.messages[0]?.role !== "system"
              ? [{ ...SYSTEM_MESSAGE }, ...loaded.messages]
              : [...loaded.messages];
        }
        status.emit(
          renderSystemNotice(`Resumed session ${loaded.id} (${loaded.turnCount} turn(s))`, theme),
        );
      } else if (config.resumeSessionId) {
        status.emit(
          renderSystemNotice(
            `Session "${config.resumeSessionId}" not found; starting a new session.`,
            theme,
          ),
        );
      }
    }

    // ── Streaming & Journal interceptor ──────────────────────────────────
    const streamJournal = createStreamAndJournalController({
      journal,
      streamingBus: config.streamingBus,
      status,
      getTurnCount: () => turnCount,
      getShowThinking: () => showThinking,
      isTurnAborted: () => Boolean(activeTurnController?.signal.aborted),
      isJournalClosed: () => journalClosed,
    });

    // ── Hook runtime ──────────────────────────────────────────────────────
    const hookRuntime = new HookRuntime({
      projectRoot: workspaceRoot,
      sessionId: runId,
      cwd: workspaceRoot,
      bypassTrust: config.bypassHookTrust ?? false,
      disabledEvents: new Set((config.disableHook ?? []) as HookEvent[]),
      disabled: config.noHooks ?? false,
    });
    hookRuntimeRef = hookRuntime;

    // ── Checkpoint Manager ────────────────────────────────────────────────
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

    // ── Status bar initial state ──────────────────────────────────────────
    status.state.model = modelName;
    status.state.mode = planMode ? "plan" : (permissionPolicy?.strategy ?? "interactive");
    status.state.contextPct = 0;
    status.state.cost = null;

    // ── Session start hook ────────────────────────────────────────────────
    try {
      const sessionResult = await hookRuntime.execute("session:start");
      if (sessionResult) {
        for (const hrRes of sessionResult.results) {
          telemetry.recordHookExecute("session:start", hrRes.durationMs);
          if (hrRes.error) {
            await journal.append({
              type: "hook:error",
              runId,
              turnIndex: 0,
              hookEvent: "session:start",
              error: hrRes.error,
              durationMs: hrRes.durationMs,
              timestamp: Date.now(),
            });
          } else {
            await journal.append({
              type: "hook:execute",
              runId,
              turnIndex: 0,
              hookEvent: "session:start",
              status: hrRes.timedOut ? "timeout" : "success",
              durationMs: hrRes.durationMs,
              timestamp: Date.now(),
            });
          }
        }
        if (sessionResult.systemMessages.length > 0 && SYSTEM_MESSAGE) {
          SYSTEM_MESSAGE.content += "\n\n" + sessionResult.systemMessages.join("\n");
          if (messageHistory[0]?.role === "system") {
            messageHistory[0] = { ...SYSTEM_MESSAGE };
          }
        }
      }
    } catch {
      // Non-fatal
    }

    rebuildCompaction();

    // ── History ───────────────────────────────────────────────────────────
    const historyLines: string[] = [];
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

    // ── Readline + InputFrame + Menu ──────────────────────────────────────
    rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: isTTY,
      history: [...historyLines].reverse(),
      historySize: 500,
      escapeCodeTimeout: 50,
    });
    frame = new InputFrame(theme);
    frame.setLineSource(() => ({
      promptWidth: displayWidth(rl.getPrompt()),
      line: rl.line,
      cursor: rl.cursor,
    }));
    frame.attach();
    rl.setPrompt(theme.bold(theme.accent("› ")));

    const menu = createMenuController({
      isTTY,
      rl,
      frame,
      skillRegistry,
      isClosing: () => replClosing,
    });

    const reprompt = (): void => {
      if (replClosing) return;
      try {
        status.printStatusBar();
        frame.open(() => rl.prompt());
      } catch {
        // readline may have been closed between guard and call
      }
    };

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

    // ── Ctrl+X Ctrl+E chord & bracketed paste state ───────────────────────
    let ctrlXPending = false;
    const paste = new PasteBuffer();
    let pastePrefix = "";
    let pasteSeq = 0;
    const pastedBlocks = new Map<string, string>();
    if (isTTY) process.stdout.write(BRACKETED_PASTE_ON);

    const openEditor = () => {
      const rlI = rl as unknown as readline.Interface & {
        line: string;
        cursor: number;
        _refreshLine: () => void;
      };
      openExternalEditor({
        rl: rlI,
        frame,
        onStatusPause: () => status.pause(),
        onStatusResume: () => {
          status.resume();
          status.startTimer();
          status.paintStatusBar();
        },
      });
    };

    const onKeypress = (
      _chunk: unknown,
      key?: { name?: string; ctrl?: boolean; shift?: boolean; sequence?: string },
    ) => {
      if (!key || pendingApproval) return;

      if (menu.state.active) {
        const rlI = rl as unknown as {
          line: string;
          cursor: number;
          historyIndex?: number;
          _refreshLine: () => void;
        };
        if (key.name === "up" || key.name === "down") {
          const delta = key.name === "up" ? -1 : 1;
          menu.state.selected =
            (menu.state.selected + delta + menu.state.entries.length) % menu.state.entries.length;
          setImmediate(() => {
            if (!menu.state.active) return;
            rlI.historyIndex = -1;
            rlI.line = "/";
            rlI.cursor = 1;
            menu.erase();
            rlI._refreshLine();
            menu.render();
          });
          return;
        }
        if (key.name === "return") return;
        if (key.name === "escape" || matchesBinding(key, keybindings.get("escape") ?? [])) {
          menu.deactivate();
          return;
        }
        menu.deactivate();
      }

      if (!key.ctrl && isTTY) {
        const rlI = rl as unknown as { line: string };
        setImmediate(() => {
          if (rlI.line === "/" && !menu.state.active && !pendingApproval && !replClosing) {
            menu.activate();
          }
        });
      }

      if (key.name === "paste-start") {
        pastePrefix = rl.line;
        paste.start();
        return;
      }
      if (key.name === "paste-end") {
        const { block: rawBlock, echoedRows } = paste.end(rl.line);
        if (echoedRows === 0) {
          pastePrefix = "";
          return;
        }
        const prefix = pastePrefix;
        pastePrefix = "";
        const block =
          prefix && rawBlock.startsWith(prefix) ? rawBlock.slice(prefix.length) : rawBlock;
        const placeholder = pastePlaceholder(block, ++pasteSeq);
        pastedBlocks.set(placeholder, block);
        const nextLine = prefix + placeholder;
        const rlI = rl as unknown as { line: string; cursor: number; _refreshLine: () => void };
        rlI.line = nextLine;
        rlI.cursor = nextLine.length;
        if (isTTY) {
          frame.close();
          process.stdout.write(`\r\x1b[${echoedRows + 2}A\x1b[0J`);
          frame.open(() => rl.prompt());
          rlI.line = nextLine;
          rlI.cursor = nextLine.length;
          rlI._refreshLine();
          frame.repaint();
        } else {
          rlI._refreshLine();
        }
        return;
      }

      const openEditorBindings = keybindings.get("openEditor") ?? [];
      if (openEditorBindings.length > 0 && matchesBinding(key, openEditorBindings)) {
        openEditor();
        return;
      }

      if (key.ctrl && key.name === "x") {
        ctrlXPending = true;
        return;
      }
      if (ctrlXPending) {
        ctrlXPending = false;
        if (key.ctrl && key.name === "e") {
          openEditor();
          return;
        }
      }

      // Dynamic Tab completion reading live menu entries
      if (matchesBinding(key, keybindings.get("tabComplete") ?? [])) {
        const rlI = rl as unknown as { line: string; cursor: number; _refreshLine: () => void };
        if (rlI.line.startsWith("/")) {
          const matches = menu.getCommandNames().filter((c) => c.startsWith(rlI.line));
          if (matches.length === 1) {
            rlI.line = matches[0]!;
            rlI.cursor = matches[0]!.length;
            rlI._refreshLine();
          } else if (matches.length > 1) {
            status.emit(theme.dim(matches.join("  ")));
          }
        }
      }
    };
    process.stdin.on("keypress", onKeypress);

    // ── Ctrl-C handling ───────────────────────────────────────────────────
    let lastIdleSigintMs = 0;
    let lastSigintHandledMs = 0;
    const onSigint = () => {
      const now = Date.now();
      if (now - lastSigintHandledMs < 50) return;
      lastSigintHandledMs = now;

      if (menu.state.active) {
        menu.deactivate();
        const rlI = rl as unknown as { line: string; cursor: number; _refreshLine: () => void };
        rlI.line = "";
        rlI.cursor = 0;
        rlI._refreshLine();
        return;
      }
      if (pendingApproval) {
        console.log("\n" + theme.dim("Approval cancelled."));
        pendingApproval.resolve("n");
        if (activeTurnController && !activeTurnController.signal.aborted) {
          if (sm.canSend("cancelling")) sm.send("cancelling");
          activeTurnController.abort();
        }
        return;
      }
      if (activeTurnController) {
        if (!activeTurnController.signal.aborted) {
          status.stopSpinner();
          console.log("\n" + theme.dim("Interrupted."));
          if (sm.canSend("cancelling")) sm.send("cancelling");
          activeTurnController.abort();
        }
        return;
      }
      if (rl.line.length > 0) {
        rl.write(null as unknown as string, { ctrl: true, name: "u" });
        lastIdleSigintMs = 0;
        return;
      }
      if (now - lastIdleSigintMs < 1500) {
        replClosing = true;
        frame.close();
        process.stdout.write((isTTY ? "\n\x1b[2K" : "\n") + theme.bold("Goodbye.") + "\n");
        rl.close();
      } else {
        lastIdleSigintMs = now;
        frame.close();
        process.stdout.write(
          (isTTY ? "\n\x1b[2K" : "\n") +
            theme.dim("Press Ctrl-C again to exit (or /exit).") +
            "\n",
        );
        reprompt();
      }
    };
    process.on("SIGINT", onSigint);
    rl.on("SIGINT", onSigint);

    // ── Welcome box ───────────────────────────────────────────────────────
    const home = homedir();
    const tilde = (p: string): string => (home && p.startsWith(home) ? "~" + p.slice(home.length) : p);
    const toolNames = toolRuntime.getToolNames();
    const tips: string[] = [
      `${theme.dim("Provider")}  ${config.providerName}`,
      `${theme.dim("Tools")}     ${toolNames.length}`,
    ];
    if (pluginLoader.count > 0) tips.push(`${theme.dim("Plugins")}   ${pluginLoader.count}`);
    if (config.configPath) tips.push(`${theme.dim("Config")}    ${tilde(config.configPath)}`);
    tips.push(`${theme.dim("Journal")}   ${tilde(journalPath)}`);
    const hookCount = Object.values(hookRuntime.getConfig().hooks).reduce(
      (sum, rules) => sum + (rules?.length ?? 0),
      0,
    );
    if (hookCount > 0) tips.push(`${theme.dim("Hooks")}     ${hookCount} rule(s)`);
    if (memoryStore) {
      const memSummary = memoryStore.summary();
      const memTotal = memSummary.instructions + memSummary.auto + memSummary.rules;
      if (memTotal > 0) tips.push(`${theme.dim("Memory")}    ${memTotal} entry/ies`);
    }
    tips.push("");
    tips.push(theme.italic(theme.dim("/help for commands")));

    const welcomeBoxOpts = {
      title: `Helm v${getHelmVersion()}`,
      greeting: "Welcome back!",
      cwd: tilde(workspaceRoot),
      tips,
    };

    let welcomeLineCount = 0;
    let welcomeActive = true;

    const printWelcome = (): void => {
      const box = renderWelcomeBox(welcomeBoxOpts);
      const lines = box.split("\n");
      welcomeLineCount = lines.length + 2;
      process.stdout.write("\n" + box + "\n\n");
    };

    const redrawWelcome = (): void => {
      if (!welcomeActive || !process.stdout.isTTY) return;
      frame.close();
      const eraseRows = welcomeLineCount + 3;
      process.stdout.write(`\r\x1b[${eraseRows}A\x1b[0J`);
      printWelcome();
      reprompt();
    };

    printWelcome();
    reprompt();
    process.stdout.on("resize", redrawWelcome);

    // ── Command & Turn contexts ───────────────────────────────────────────
    const makeSkillContext = () => {
      const tools = new Map<string, Tool>();
      for (const t of toolRuntime.list()) tools.set(t.name, t);
      return {
        tools,
        messages: messageHistory as unknown as Message[],
        addMessage: (msg: Message) => {
          messageHistory.push(msg as MessageRecord);
        },
        runId,
      };
    };

    const cmdCtx: ReplCommandContext = {
      config,
      isTTY,
      runId,
      workspaceRoot,
      providerKind,
      budgetMode,
      systemMessage: SYSTEM_MESSAGE,
      journal,
      toolRuntime,
      workspaceGuard,
      taskStore,
      shellEscapeTool,
      bgManager,
      sessionStore,
      usageTracker,
      tokenCounter,
      contextBuilder,
      checkpointMgr,
      status,
      menu,
      rl,
      seenRuleSources,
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
      config,
      runId,
      workspaceRoot,
      providerKind,
      budgetMode,
      journal,
      toolRuntime,
      workspaceGuard,
      contextBuilder,
      hookRuntime,
      telemetry,
      usageTracker,
      memoryStore,
      checkpointMgr,
      streamingBus: config.streamingBus,
      sm,
      status,
      streamJournal,
      seenRuleSources,
      preEditSnapshots,
      activeToolSpans,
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

    // ── Input router ──────────────────────────────────────────────────────
    const runAgentInput = async (promptText: string): Promise<void> => {
      if (sm.state !== "idle") {
        sm.enqueue(promptText);
        status.emit(theme.dim("⏳ Queued — waiting for current turn to finish"));
        return;
      }

      const { blockedByHook } = await executeAgentTurn(turnCtx, promptText);
      if (blockedByHook) {
        hr();
        reprompt();
        return;
      }

      if (replClosing) return;

      const queued = sm.dequeue();
      if (queued) {
        await processInput(queued);
      } else {
        reprompt();
      }
    };

    const processInput = async (input: string): Promise<void> => {
      if (replClosing) return;
      const trimmed = input.trim();
      historyLines.push(trimmed);
      if (welcomeActive) {
        welcomeActive = false;
        process.stdout.removeListener("resize", redrawWelcome);
      }

      if (trimmed.startsWith("/")) {
        const directRes = await handleDirectSlashCommand(cmdCtx, trimmed);
        if (directRes.kind === "exit" || directRes.kind === "menu") {
          return;
        }
        if (directRes.kind === "handled") {
          hr();
          reprompt();
          return;
        }
        if (directRes.kind === "retry") {
          await runAgentInput(directRes.prompt);
          return;
        }

        // Skill dispatch — handles /help, /tools, /clear, /exit, /plugins, /hooks, /usage, /cost, /memory, user skills
        const parsed = parseSkillInput(trimmed);
        const result = await skillRegistry.execute(parsed.name, parsed.input, makeSkillContext());
        if (result) console.log(result);
        if (replClosing) {
          rl.close();
          return;
        }
        hr();
        reprompt();
        return;
      }

      if (trimmed.startsWith("!")) {
        await handleShellEscape(cmdCtx, trimmed);
        hr();
        reprompt();
        return;
      }

      await runAgentInput(trimmed);
    };

    // ── Readline events ───────────────────────────────────────────────────
    const handleLine = (line: string): Promise<void> | null => {
      if (pendingApproval) {
        const resolver = pendingApproval.resolve;
        resolver(line);
        return null;
      }
      if (replClosing) return null;
      if (paste.pasting) {
        paste.pushInner(line);
        return null;
      }

      if (menu.state.active) {
        const selected = menu.state.entries[menu.state.selected];
        menu.deactivate(false, true);
        if (selected && line.trim() === "/") {
          frame.close({ afterNewline: true });
          return processInput(selected.name).catch((err) => {
            console.error(`REPL error: ${(err as Error).message}`);
            if (!replClosing) {
              hr();
              reprompt();
            }
          });
        }
      }

      frame.close({ afterNewline: true });

      const expanded = pastedBlocks.size > 0 ? expandPastes(line, pastedBlocks) : line;
      pastedBlocks.clear();

      if (!expanded.trim()) {
        if (replClosing) return null;
        if (isTTY) {
          const eraseRows = 2 + frame.inputRowCount;
          process.stdout.write(`\x1b[${eraseRows}A\x1b[0J`);
        }
        reprompt();
        return null;
      }

      if (isTTY) process.stdout.write("\n");
      return processInput(expanded).catch((err) => {
        console.error(`REPL error: ${(err as Error).message}`);
        if (!replClosing) {
          hr();
          reprompt();
        }
      });
    };

    let pipedChain = Promise.resolve();
    rl.on("line", (line) => {
      if (isTTY || pendingApproval || paste.pasting) {
        void handleLine(line);
      } else {
        pipedChain = pipedChain.then(async () => {
          const p = handleLine(line);
          if (p) await p;
        });
      }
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
        process.stdin.off("keypress", onKeypress);
        process.stdout.off("resize", redrawWelcome);
        process.off("SIGINT", onSigint);
        streamJournal.dispose();
        if (isTTY) process.stdout.write(BRACKETED_PASTE_OFF);
        await bgManager?.killAll().catch(() => {});
        try {
          writeFileSync(HELM_HISTORY_FILE, historyLines.slice(-500).join("\n"), "utf-8");
        } catch {
          // Non-fatal
        }
        try {
          await hookRuntime.execute("session:end");
        } catch {
          // Non-fatal
        }
        try {
          saveCurrentSession();
        } catch {
          // Non-fatal
        }
        try {
          usageTracker.saveSession();
        } catch {
          // Non-fatal
        }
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
          if (!isTTY) {
            await pipedChain.catch(() => {});
          }
          await shutdown();
        };
        void finish();
      });
    });
  } catch (err) {
    status.stopSpinner();
    if (frame) frame.detach();
    status.stopTimer();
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
