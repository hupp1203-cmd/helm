import type { NonInteractiveStrategy, RiskLevel } from "@helm/core";
import type { CompactionStrategy } from "@helm/runtime";
import { VALID_THEME_PRESETS, type ThemePreset } from "./theme.js";
import {
  VALID_PRESET_KINDS,
  VALID_PROVIDER_KINDS,
  VALID_REASONING_EFFORTS,
  getHelmVersion,
  isBudgetMode,
  isNonInteractiveStrategy,
  isPresetKind,
  isProviderKind,
  isReasoningEffort,
  isThemePreset,
  loadMcpConfig,
  parseNonNegativeBudget,
  parseNonNegativeIntFlag,
  parsePositiveIntFlag,
  parsePositiveNumberFlag,
  parseRiskLevelName,
  printHelp,
  type HelmSettings,
} from "./cli-config.js";
import type {
  BudgetMode,
  McpServerFlag,
  PresetProviderKind,
  ReasoningEffort,
  ReplProviderKind,
} from "./repl-types.js";

export interface ParsedReplArgs {
  providerKind: ReplProviderKind;
  fallbackProvider?: PresetProviderKind;
  fallbackModel?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  maxTokens?: number;
  promptCaching?: boolean;
  noToolStream: boolean;
  reasoningEffort?: ReasoningEffort;
  stream?: boolean;
  toolTimeoutMs?: number;
  toolsPath?: string;
  permsPath?: string;
  workspaceRoot?: string;
  sessionsDir?: string;
  continueSession: boolean;
  resumeSessionId?: string;
  nonInteractive?: NonInteractiveStrategy;
  riskThreshold?: RiskLevel;
  compaction?: CompactionStrategy;
  compactionKeepTurns: number;
  tokenBudgetMax?: number;
  budgetMode: BudgetMode;
  showThinking: boolean;
  maxTurns: number;
  subagent: boolean;
  subagentMaxDepth: number;
  subagentTimeoutMs?: number;
  subagentMaxCostUsd?: number;
  noBash: boolean;
  noGit: boolean;
  noWebFetch: boolean;
  noParallelTools: boolean;
  retries: number;
  themePreset?: ThemePreset;
  systemPrompt?: string | null;
  promptFile?: string;
  promptVars: Record<string, string>;
  outputStyle?: string;
  appendPrompt?: string;
  noHooks: boolean;
  disableHook: string[];
  bypassHookTrust: boolean;
  noTelemetry: boolean;
  telemetryVerbose: boolean;
  noCheckpoint: boolean;
  checkpointRetention?: number;
  checkpointDir?: string;
  gitCheckpoint: boolean;
  budgetSession?: number;
  budgetDaily?: number;
  budgetMonthly?: number;
  budgetWarning?: number;
  noBudget: boolean;
  noMemory: boolean;
  noAutoMemory: boolean;
  mcpServers: McpServerFlag[];
}

export function parseReplArgs(
  args: string[],
  base: HelmSettings = {},
): ParsedReplArgs {
  // Apply config file first, CLI flags override
  let providerKind: ReplProviderKind =
    base.provider && isProviderKind(base.provider) ? base.provider : "scripted";
  let fallbackProvider: PresetProviderKind | undefined =
    base.fallbackProvider && isPresetKind(base.fallbackProvider)
      ? base.fallbackProvider
      : undefined;
  let fallbackModel: string | undefined = base.fallbackModel;
  let model: string | undefined = base.model;
  let apiKey: string | undefined = base.apiKey;
  let baseUrl: string | undefined = base.baseUrl;
  let maxTokens: number | undefined =
    typeof base.maxTokens === "number" && Number.isInteger(base.maxTokens) && base.maxTokens > 0
      ? base.maxTokens
      : undefined;
  let promptCaching: boolean | undefined =
    typeof base.promptCaching === "boolean" ? base.promptCaching : undefined;
  let noToolStream = base.noToolStream ?? false;
  let reasoningEffort: ReasoningEffort | undefined =
    base.reasoningEffort && isReasoningEffort(base.reasoningEffort)
      ? base.reasoningEffort
      : undefined;
  let stream: boolean | undefined =
    typeof base.stream === "boolean" ? base.stream : undefined;
  let toolTimeoutMs: number | undefined =
    typeof base.toolTimeoutMs === "number" &&
    Number.isInteger(base.toolTimeoutMs) &&
    base.toolTimeoutMs > 0
      ? base.toolTimeoutMs
      : undefined;
  let systemPrompt: string | null | undefined = base.systemPrompt;
  let toolsPath: string | undefined = base.tools;
  let permsPath: string | undefined = base.perms;
  let workspaceRoot: string | undefined = base.workspace;
  let sessionsDir: string | undefined = base.sessionsDir;
  let continueSession = false;
  let resumeSessionId: string | undefined;
  let nonInteractive: NonInteractiveStrategy | undefined;
  let riskThreshold: RiskLevel | undefined;
  let compaction: CompactionStrategy | undefined = base.compaction;
  let compactionKeepTurns = base.compactionKeepTurns ?? 2;
  let tokenBudgetMax: number | undefined = base.tokenBudget;
  let budgetMode: BudgetMode =
    base.budgetMode && isBudgetMode(base.budgetMode) ? base.budgetMode : "context-window";
  let showThinking = base.showThinking ?? false;
  let maxTurns = base.maxTurns ?? 20;
  let subagent = base.subagent ?? false;
  let subagentMaxDepth = base.subagentMaxDepth ?? 3;
  let subagentTimeoutMs: number | undefined =
    typeof base.subagentTimeoutMs === "number" &&
    Number.isInteger(base.subagentTimeoutMs) &&
    base.subagentTimeoutMs > 0
      ? base.subagentTimeoutMs
      : undefined;
  let subagentMaxCostUsd: number | undefined =
    typeof base.subagentMaxCostUsd === "number" &&
    Number.isFinite(base.subagentMaxCostUsd) &&
    base.subagentMaxCostUsd > 0
      ? base.subagentMaxCostUsd
      : undefined;
  let noBash = base.noBash ?? false;
  let noGit = base.noGit ?? false;
  let noWebFetch = base.noWebFetch ?? false;
  let noParallelTools = base.noParallelTools ?? false;
  let retries = base.retries ?? 2;
  let themePreset: ThemePreset | undefined =
    base.theme && isThemePreset(base.theme) ? base.theme : undefined;
  let promptFile: string | undefined;
  const promptVars: Record<string, string> = {};
  let outputStyle: string | undefined;
  let appendPrompt: string | undefined;
  let noHooks = false;
  const disableHook: string[] = [];
  let bypassHookTrust = false;
  let noTelemetry = false;
  let telemetryVerbose = false;
  let budgetSession: number | undefined;
  let budgetDaily: number | undefined;
  let budgetMonthly: number | undefined;
  let budgetWarning: number | undefined;
  let noBudget = false;
  let noMemory = false;
  let noAutoMemory = false;
  let noCheckpoint = false;
  let checkpointRetention: number | undefined;
  let checkpointDir: string | undefined;
  let gitCheckpoint = false;
  const mcpServers: McpServerFlag[] = [];

  if (base.nonInteractive && isNonInteractiveStrategy(base.nonInteractive)) {
    nonInteractive = base.nonInteractive;
  }
  if (base.riskThreshold) {
    const parsedRisk = parseRiskLevelName(base.riskThreshold);
    if (parsedRisk !== null) riskThreshold = parsedRisk;
  }

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else if (arg === "--version" || arg === "-v") {
      console.log(getHelmVersion());
      process.exit(0);
    } else if (arg.startsWith("--provider=")) {
      const p = arg.slice("--provider=".length);
      if (!isProviderKind(p)) {
        console.error(
          `Invalid --provider: ${p}. Must be one of: ${VALID_PROVIDER_KINDS.join(", ")}.`,
        );
        process.exit(1);
      }
      providerKind = p;
    } else if (arg.startsWith("--fallback-provider=")) {
      const p = arg.slice("--fallback-provider=".length);
      if (!isPresetKind(p)) {
        console.error(
          `Invalid --fallback-provider: ${p}. Must be one of: ${VALID_PRESET_KINDS.join(", ")}.`,
        );
        process.exit(1);
      }
      fallbackProvider = p;
    } else if (arg.startsWith("--fallback-model=")) {
      fallbackModel = arg.slice("--fallback-model=".length);
    } else if (arg.startsWith("--model=")) {
      model = arg.slice("--model=".length);
    } else if (arg.startsWith("--api-key=")) {
      apiKey = arg.slice("--api-key=".length);
    } else if (arg.startsWith("--base-url=")) {
      const val = arg.slice("--base-url=".length).trim();
      if (!val) {
        console.error("Invalid --base-url: value cannot be empty.");
        process.exit(1);
      }
      baseUrl = val;
    } else if (arg.startsWith("--max-tokens=")) {
      maxTokens = parsePositiveIntFlag("--max-tokens", arg.slice("--max-tokens=".length));
    } else if (arg === "--prompt-cache") {
      promptCaching = true;
    } else if (arg === "--no-prompt-cache") {
      promptCaching = false;
    } else if (arg === "--no-tool-stream") {
      noToolStream = true;
    } else if (arg.startsWith("--reasoning-effort=")) {
      const effort = arg.slice("--reasoning-effort=".length).trim();
      if (!isReasoningEffort(effort)) {
        console.error(
          `Invalid --reasoning-effort: ${effort}. Must be one of: ${VALID_REASONING_EFFORTS.join(", ")}.`,
        );
        process.exit(1);
      }
      reasoningEffort = effort;
    } else if (arg === "--no-stream") {
      stream = false;
    } else if (arg === "--stream") {
      stream = true;
    } else if (arg.startsWith("--tool-timeout=")) {
      toolTimeoutMs = parsePositiveIntFlag("--tool-timeout", arg.slice("--tool-timeout=".length));
    } else if (arg.startsWith("--tools=")) {
      toolsPath = arg.slice("--tools=".length);
    } else if (arg.startsWith("--perms=")) {
      permsPath = arg.slice("--perms=".length);
    } else if (arg.startsWith("--workspace=")) {
      workspaceRoot = arg.slice("--workspace=".length);
    } else if (arg.startsWith("--sessions-dir=")) {
      sessionsDir = arg.slice("--sessions-dir=".length);
    } else if (arg === "--continue" || arg === "-c") {
      continueSession = true;
    } else if (arg.startsWith("--resume=")) {
      resumeSessionId = arg.slice("--resume=".length);
    } else if (arg.startsWith("--system-prompt=")) {
      systemPrompt = arg.slice("--system-prompt=".length);
    } else if (arg === "--no-system-prompt") {
      systemPrompt = null;
    } else if (arg.startsWith("--non-interactive=")) {
      const s = arg.slice("--non-interactive=".length);
      if (!isNonInteractiveStrategy(s)) {
        console.error(`Invalid --non-interactive: ${s}`);
        process.exit(1);
      }
      nonInteractive = s;
    } else if (arg.startsWith("--risk-threshold=")) {
      const level = arg.slice("--risk-threshold=".length);
      const parsedRisk = parseRiskLevelName(level);
      if (parsedRisk === null) {
        console.error(`Invalid --risk-threshold: ${level}. Must be LOW, MEDIUM, HIGH, or CRITICAL.`);
        process.exit(1);
      }
      riskThreshold = parsedRisk;
    } else if (arg.startsWith("--compaction=")) {
      const s = arg.slice("--compaction=".length);
      if (s !== "summarize" && s !== "truncate") {
        console.error(`Invalid --compaction: ${s}`);
        process.exit(1);
      }
      compaction = s;
    } else if (arg.startsWith("--compaction-keep-turns=")) {
      compactionKeepTurns = parsePositiveIntFlag(
        "--compaction-keep-turns",
        arg.slice("--compaction-keep-turns=".length),
      );
    } else if (arg.startsWith("--token-budget=")) {
      tokenBudgetMax = parsePositiveNumberFlag(
        "--token-budget",
        arg.slice("--token-budget=".length),
      );
    } else if (arg.startsWith("--budget-mode=")) {
      const m = arg.slice("--budget-mode=".length);
      if (!isBudgetMode(m)) {
        console.error(`Invalid --budget-mode: ${m}. Must be context-window or cumulative.`);
        process.exit(1);
      }
      budgetMode = m;
    } else if (arg === "--show-thinking") {
      showThinking = true;
    } else if (arg === "--no-thinking") {
      showThinking = false;
    } else if (arg.startsWith("--max-turns=")) {
      maxTurns = parsePositiveIntFlag("--max-turns", arg.slice("--max-turns=".length));
    } else if (arg.startsWith("--retries=")) {
      retries = parseNonNegativeIntFlag("--retries", arg.slice("--retries=".length));
    } else if (arg === "--subagent") {
      subagent = true;
    } else if (arg.startsWith("--subagent-max-depth=")) {
      subagentMaxDepth = parsePositiveIntFlag(
        "--subagent-max-depth",
        arg.slice("--subagent-max-depth=".length),
      );
    } else if (arg.startsWith("--subagent-timeout=")) {
      subagentTimeoutMs = parsePositiveIntFlag(
        "--subagent-timeout",
        arg.slice("--subagent-timeout=".length),
      );
    } else if (arg.startsWith("--subagent-max-cost=")) {
      subagentMaxCostUsd = parsePositiveNumberFlag(
        "--subagent-max-cost",
        arg.slice("--subagent-max-cost=".length),
      );
    } else if (arg === "--no-bash") {
      noBash = true;
    } else if (arg === "--no-git") {
      noGit = true;
    } else if (arg === "--no-web-fetch") {
      noWebFetch = true;
    } else if (arg === "--no-parallel-tools") {
      noParallelTools = true;
    } else if (arg.startsWith("--theme=")) {
      const preset = arg.slice("--theme=".length);
      if (!isThemePreset(preset)) {
        console.error(
          `Invalid --theme: ${preset}. Must be one of: ${VALID_THEME_PRESETS.join(", ")}.`,
        );
        process.exit(1);
      }
      themePreset = preset;
    } else if (arg.startsWith("--mcp-server=")) {
      const val = arg.slice("--mcp-server=".length);
      const eq = val.indexOf("=");
      if (eq === -1) {
        console.error(`Invalid --mcp-server: ${val}. Expected <name>=<command>`);
        process.exit(1);
      }
      const name = val.slice(0, eq).trim();
      const cmdStr = val.slice(eq + 1).trim();
      if (!name || !cmdStr) {
        console.error(`Invalid --mcp-server: ${val}. Expected <name>=<command>`);
        process.exit(1);
      }
      const parts = cmdStr.split(/\s+/);
      mcpServers.push({ name, transport: "stdio", command: parts[0]!, args: parts.slice(1) });
    } else if (arg.startsWith("--mcp-config=")) {
      const configPath = arg.slice("--mcp-config=".length);
      try {
        mcpServers.push(...loadMcpConfig(configPath));
      } catch (err) {
        console.error(`Failed to load --mcp-config: ${(err as Error).message}`);
        process.exit(1);
      }
    } else if (arg.startsWith("--prompt-file=")) {
      promptFile = arg.slice("--prompt-file=".length);
    } else if (arg.startsWith("--prompt-var=")) {
      const val = arg.slice("--prompt-var=".length);
      const eqIdx = val.indexOf("=");
      if (eqIdx <= 0) {
        console.error(`Invalid --prompt-var: ${val}. Expected key=value`);
        process.exit(1);
      }
      promptVars[val.slice(0, eqIdx)] = val.slice(eqIdx + 1);
    } else if (arg.startsWith("--output-style=")) {
      outputStyle = arg.slice("--output-style=".length);
    } else if (arg.startsWith("--append-prompt=")) {
      appendPrompt = arg.slice("--append-prompt=".length);
    } else if (arg === "--no-hooks") {
      noHooks = true;
    } else if (arg.startsWith("--disable-hook=")) {
      disableHook.push(arg.slice("--disable-hook=".length));
    } else if (arg === "--dangerously-bypass-hook-trust") {
      bypassHookTrust = true;
    } else if (arg === "--no-telemetry") {
      noTelemetry = true;
    } else if (arg === "--telemetry-verbose") {
      telemetryVerbose = true;
    } else if (arg.startsWith("--budget-session=")) {
      budgetSession = parseNonNegativeBudget("--budget-session", arg.slice("--budget-session=".length));
    } else if (arg.startsWith("--budget-daily=")) {
      budgetDaily = parseNonNegativeBudget("--budget-daily", arg.slice("--budget-daily=".length));
    } else if (arg.startsWith("--budget-monthly=")) {
      budgetMonthly = parseNonNegativeBudget("--budget-monthly", arg.slice("--budget-monthly=".length));
    } else if (arg.startsWith("--budget-warning=")) {
      const v = parseNonNegativeBudget("--budget-warning", arg.slice("--budget-warning=".length));
      if (v > 1) {
        console.error(`Invalid --budget-warning: ${v}. Must be between 0 and 1.`);
        process.exit(1);
      }
      budgetWarning = v;
    } else if (arg === "--no-budget") {
      noBudget = true;
    } else if (arg === "--no-memory") {
      noMemory = true;
    } else if (arg === "--no-auto-memory") {
      noAutoMemory = true;
    } else if (arg === "--no-checkpoint") {
      noCheckpoint = true;
    } else if (arg.startsWith("--checkpoint-retention=")) {
      checkpointRetention = parsePositiveIntFlag(
        "--checkpoint-retention",
        arg.slice("--checkpoint-retention=".length),
      );
    } else if (arg.startsWith("--checkpoint-dir=")) {
      checkpointDir = arg.slice("--checkpoint-dir=".length);
    } else if (arg === "--git-checkpoint") {
      gitCheckpoint = true;
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag: ${arg}. Run "helm --help" for usage.`);
      process.exit(1);
    }
  }

  return {
    providerKind,
    fallbackProvider,
    fallbackModel,
    model,
    apiKey,
    baseUrl,
    maxTokens,
    promptCaching,
    noToolStream,
    reasoningEffort,
    stream,
    toolTimeoutMs,
    toolsPath,
    permsPath,
    workspaceRoot,
    sessionsDir,
    continueSession,
    resumeSessionId,
    nonInteractive,
    riskThreshold,
    compaction,
    compactionKeepTurns,
    tokenBudgetMax,
    budgetMode,
    showThinking,
    maxTurns,
    subagent,
    subagentMaxDepth,
    subagentTimeoutMs,
    subagentMaxCostUsd,
    noBash,
    noGit,
    noWebFetch,
    noParallelTools,
    retries,
    themePreset,
    systemPrompt,
    promptFile,
    promptVars,
    outputStyle,
    appendPrompt,
    noHooks,
    disableHook,
    bypassHookTrust,
    noTelemetry,
    telemetryVerbose,
    budgetSession,
    budgetDaily,
    budgetMonthly,
    budgetWarning,
    noBudget,
    noMemory,
    noAutoMemory,
    noCheckpoint,
    checkpointRetention,
    checkpointDir,
    gitCheckpoint,
    mcpServers,
  };
}
