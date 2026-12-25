import { homedir } from "node:os";
import { join } from "node:path";
import {
  RiskLevel,
  type JsonlJournal,
  type PermissionPolicy,
  type RunEvent,
  type Tool,
} from "@helm/core";
import {
  BackgroundTaskManager,
  BashSafety,
  PermissionRuntime,
  SubagentRuntime,
  TaskStore,
  ToolRuntime,
  WorkspaceGuard,
  createBashTool,
  createSubagentTool,
  registerBackgroundTools,
  registerBashTool,
  registerFileTools,
  registerGitTools,
  registerTaskTools,
  registerWebFetchTool,
  type AgentLoopOptions,
  type MessageRecord,
} from "@helm/runtime";
import type { McpRegistry, AnyMcpServerConfig } from "@helm/mcp";
import type { PluginLoader } from "@helm/plugin";
import { SkillRegistry, createBuiltinSkills, loadUserSkills } from "@helm/skill";
import { PromptBuilder } from "@helm/prompt";
import { MemoryStore } from "@helm/memory";
import type { HookRuntime } from "@helm/hooks";
import type { TelemetryManager } from "@helm/telemetry";
import type { UsageTracker } from "@helm/usage";
import { theme } from "./theme.js";
import { renderErrorCard, renderSystemNotice } from "./transcript.js";
import type { SavedSession, SessionStore } from "./session-store.js";
import {
  READ_ONLY_BUILTINS,
  getHelmVersion,
  loadJson,
  parseRiskLevelName,
} from "./cli-config.js";
import { EXTRA_DIRECT_COMMANDS } from "./repl-menu.js";
import type { StatusController } from "./repl-ui.js";
import type {
  McpServerFlag,
  PermRule,
  ReplConfig,
  ReplProviderKind,
  ToolDef,
} from "./repl-types.js";

export function toMcpServerConfig(flag: McpServerFlag): AnyMcpServerConfig {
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

export interface BootstrappedTools {
  permissionRuntime: PermissionRuntime;
  permissionPolicy: PermissionPolicy | undefined;
  toolRuntime: ToolRuntime;
  workspaceGuard: WorkspaceGuard;
  taskStore: TaskStore;
  bgManager: BackgroundTaskManager | undefined;
  shellEscapeTool: Tool;
}

export function bootstrapPermissionsAndTools(opts: {
  config: ReplConfig;
  runId: string;
  journalPath: string;
  workspaceRoot: string;
  onSubagentEvent?: (event: RunEvent) => void;
  resolveSubagentUsageMeta?: AgentLoopOptions["resolveUsageMeta"];
}): BootstrappedTools {
  const {
    config,
    runId,
    journalPath,
    workspaceRoot,
    onSubagentEvent,
    resolveSubagentUsageMeta,
  } = opts;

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

  const toolRuntime = new ToolRuntime(permissionRuntime, permissionPolicy, {
    ...(config.toolTimeoutMs !== undefined ? { defaultTimeoutMs: config.toolTimeoutMs } : {}),
  });
  let workspaceGuard: WorkspaceGuard;
  let taskStore = new TaskStore();
  let bgManager: BackgroundTaskManager | undefined;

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
      ...(config.subagentTimeoutMs !== undefined ? { timeoutMs: config.subagentTimeoutMs } : {}),
      ...(config.subagentMaxCostUsd !== undefined ? { maxCostUsd: config.subagentMaxCostUsd } : {}),
      ...(onSubagentEvent ? { onEvent: onSubagentEvent } : {}),
      ...(resolveSubagentUsageMeta
        ? { agentLoopOptions: { resolveUsageMeta: resolveSubagentUsageMeta } }
        : {}),
    });
    toolRuntime.register(createSubagentTool(subagentRuntime, runId, 0));
  }

  return {
    permissionRuntime,
    permissionPolicy,
    toolRuntime,
    workspaceGuard,
    taskStore,
    bgManager,
    shellEscapeTool,
  };
}

export async function connectMcpAndPlugins(opts: {
  config: ReplConfig;
  mcpRegistry: McpRegistry;
  pluginLoader: PluginLoader;
  toolRuntime: ToolRuntime;
  status: StatusController;
  onMcpConnected: () => void;
  onPluginsLoaded: () => void;
}): Promise<void> {
  const { config, mcpRegistry, pluginLoader, toolRuntime, status, onMcpConnected, onPluginsLoaded } =
    opts;

  if (config.mcpServers && config.mcpServers.length > 0) {
    onMcpConnected();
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

  onPluginsLoaded();
  const pluginResults = await pluginLoader.loadAll();
  for (const r of pluginResults) {
    if (r.status === "failed") {
      status.emit(renderSystemNotice(`Plugin "${r.pluginName}" failed: ${r.error}`, theme));
    }
  }
  for (const tool of pluginLoader.getTools()) {
    toolRuntime.replace(tool);
  }
}

export async function buildInitialSystemMessage(opts: {
  config: ReplConfig;
  providerKind: ReplProviderKind;
  modelName: string;
  workspaceRoot: string;
  runId: string;
  toolCount: number;
  mcpInstructions: string;
  journal: JsonlJournal;
}): Promise<{ systemMessage: MessageRecord | null; memoryStore: MemoryStore | undefined }> {
  const {
    config,
    providerKind,
    modelName,
    workspaceRoot,
    runId,
    toolCount,
    mcpInstructions,
    journal,
  } = opts;

  const memoryStore = config.noMemory
    ? undefined
    : new MemoryStore({ projectDir: join(workspaceRoot, ".helm", "memory") });

  const promptBuilder = PromptBuilder.create()
    .withProvider(providerKind)
    .registerBuiltins({
      agentName: "Helm",
      providerName: config.providerName,
      modelName,
      toolCount,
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
  const systemMessage: MessageRecord | null = builtPrompt.content
    ? { role: "system", content: builtPrompt.content }
    : null;

  if (memoryStore && systemMessage) {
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
      systemMessage.content += "\n\n" + memoryParts.join("\n\n");
    }
  }

  return { systemMessage, memoryStore };
}

export async function runSessionStartHook(opts: {
  hookRuntime: HookRuntime;
  telemetry: TelemetryManager;
  journal: JsonlJournal;
  runId: string;
  systemMessage: MessageRecord | null;
  messageHistory: MessageRecord[];
}): Promise<void> {
  const { hookRuntime, telemetry, journal, runId, systemMessage, messageHistory } = opts;
  try {
    const sessionResult = await hookRuntime.execute("session:start");
    if (!sessionResult) return;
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
    if (sessionResult.systemMessages.length > 0 && systemMessage) {
      systemMessage.content += "\n\n" + sessionResult.systemMessages.join("\n");
      if (messageHistory[0]?.role === "system") {
        messageHistory[0] = { ...systemMessage };
      }
    }
  } catch {
    // Non-fatal
  }
}

export function buildWelcomeBoxOpts(opts: {
  config: ReplConfig;
  workspaceRoot: string;
  journalPath: string;
  toolCount: number;
  pluginCount: number;
  hookRuntime: HookRuntime;
  memoryStore: MemoryStore | undefined;
}): { title: string; greeting: string; cwd: string; tips: string[] } {
  const { config, workspaceRoot, journalPath, toolCount, pluginCount, hookRuntime, memoryStore } =
    opts;
  const home = homedir();
  const tilde = (p: string): string => (home && p.startsWith(home) ? "~" + p.slice(home.length) : p);
  const tips: string[] = [
    `${theme.dim("Provider")}  ${config.providerName}`,
    `${theme.dim("Tools")}     ${toolCount}`,
  ];
  if (pluginCount > 0) tips.push(`${theme.dim("Plugins")}   ${pluginCount}`);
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

  return {
    title: `Helm v${getHelmVersion()}`,
    greeting: "Welcome back!",
    cwd: tilde(workspaceRoot),
    tips,
  };
}

export async function registerReplSkills(opts: {
  config: ReplConfig;
  runId: string;
  journal: JsonlJournal;
  journalPath: string;
  workspaceRoot: string;
  toolRuntime: ToolRuntime;
  pluginLoader: PluginLoader;
  usageTracker: UsageTracker;
  memoryStore: MemoryStore | undefined;
  status: StatusController;
  getHookRuntime: () => HookRuntime | null;
  getMessageCount: () => number;
  getTurnCount: () => number;
  getPromptHistory: (limit?: number) => string[];
  clearMessages: () => number;
  close: () => void;
}): Promise<SkillRegistry> {
  const {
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
    getHookRuntime,
    getMessageCount,
    getTurnCount,
    getPromptHistory,
    clearMessages,
    close,
  } = opts;

  const skillRegistry = new SkillRegistry({ journal, runId });
  const builtinSkills = createBuiltinSkills({
    getToolNames: () => toolRuntime.getToolNames(),
    getMessageCount,
    getTurnCount,
    providerName: config.providerName,
    journalPath,
    getPlugins: () =>
      pluginLoader.getLoadedPlugins().map((p) => ({
        name: p.name,
        version: p.version,
        toolCount: p.tools.length,
      })),
    getHooks: () => {
      const hrRef = getHookRuntime();
      if (!hrRef) return { rules: [], bypassTrust: false, disabled: true };
      const hookConfig = hrRef.getConfig();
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
      getHookRuntime()?.getTrust().trust(command, workspaceRoot);
    },
    untrustHook: (command: string) => {
      return getHookRuntime()?.getTrust().untrust(command, workspaceRoot) ?? false;
    },
    extraCommands: EXTRA_DIRECT_COMMANDS,
    getUsageStatus: () => ({
      session: usageTracker.formatSessionStatus(),
      daily: usageTracker.formatDailyStatus(),
    }),
    getCostBreakdown: () => usageTracker.formatCostBreakdown(),
    getPromptHistory,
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
    clearMessages,
    close,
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

  for (const entry of await loadUserSkills()) {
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

  return skillRegistry;
}

export function loadInitialResumedSession(opts: {
  config: ReplConfig;
  sessionStore: SessionStore;
  workspaceRoot: string;
  systemMessage: MessageRecord | null;
  status: StatusController;
}): { session: SavedSession; messages: MessageRecord[] } | null {
  const { config, sessionStore, workspaceRoot, systemMessage, status } = opts;
  if (!config.resumeSessionId && !config.continueSession) return null;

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
    return null;
  }

  if (!loaded) {
    if (config.resumeSessionId) {
      status.emit(
        renderSystemNotice(
          `Session "${config.resumeSessionId}" not found; starting a new session.`,
          theme,
        ),
      );
    }
    return null;
  }

  const messages =
    loaded.messages.length > 0
      ? systemMessage && loaded.messages[0]?.role !== "system"
        ? [{ ...systemMessage }, ...loaded.messages]
        : [...loaded.messages]
      : systemMessage
        ? [{ ...systemMessage }]
        : [];
  status.emit(
    renderSystemNotice(`Resumed session ${loaded.id} (${loaded.turnCount} turn(s))`, theme),
  );
  return { session: loaded, messages };
}
