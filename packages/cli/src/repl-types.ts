import type {
  Provider,
  RiskLevel,
  NonInteractiveStrategy,
  StreamingBus,
} from "@helm/core";
import type { CompactionStrategy } from "@helm/runtime";
import type { ThemePreset } from "./theme.js";

export type ReplProviderKind =
  | "scripted"
  | "deepseek"
  | "openai"
  | "openrouter"
  | "ollama"
  | "groq"
  | "gemini"
  | "cloudbase"
  | "anthropic"
  | "cloudbase-anthropic"
  | "custom";

export type PresetProviderKind = Exclude<ReplProviderKind, "scripted">;

export type BudgetMode = "context-window" | "cumulative";

export type ReasoningEffort = "low" | "medium" | "high";

export interface ActiveProviderMeta {
  provider: string;
  model: string;
}

export interface FallbackNoticeInfo {
  from: string;
  to: string;
  reason: string;
}

export interface McpServerFlag {
  name: string;
  transport?: "stdio" | "sse" | "streamableHttp";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  riskLevel?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
}

export interface ModelInfo {
  model: string;
  rawModel: string;
  contextWindowHint?: number;
}

export interface ReplConfig {
  provider: Provider;
  providerName: string;
  /** Provider family name for pricing/tokenization/telemetry. */
  providerKind?: ReplProviderKind;
  /** Explicit model identifier for pricing/telemetry. */
  model?: string;
  /** Raw model identifier before context-window annotation normalization (e.g. hy4-flash[1m]). */
  rawModel?: string;
  /** Context window size hint parsed from model annotation (e.g. [1m] → 1_000_000). */
  contextWindowHint?: number;
  /** Effective base URL for display in /config (never contains secrets). */
  baseUrl?: string;
  /** Configured max output tokens per response (--max-tokens). */
  maxTokens?: number;
  /** Read current maxTokens from underlying provider. */
  getMaxTokens?: () => number | undefined;
  /** Live-update maxTokens on primary (and fallback) providers. */
  onSetMaxTokens?: (maxTokens: number) => void;
  /** Callback to switch model on the underlying primary provider (even when wrapped in FallbackProvider). */
  onSwitchModel?: (model: string) => void;
  /** Read normalized active model info from underlying primary provider (even when wrapped in FallbackProvider). */
  getModelInfo?: () => ModelInfo;
  /** Read provider & model that served the most recent completion (tracks FallbackProvider active index). */
  getActiveProviderMeta?: () => ActiveProviderMeta;
  /** Register REPL listener for live FallbackProvider notices. */
  setOnFallback?: (listener: (info: FallbackNoticeInfo) => void) => void;
  /** Enable Anthropic ephemeral prompt caching (--prompt-cache). */
  promptCaching?: boolean;
  /** Read current promptCaching flag from underlying provider. */
  getPromptCaching?: () => boolean | undefined;
  /** Token budget enforcement mode (--budget-mode; default "context-window"). */
  budgetMode?: BudgetMode;
  /** Stream live reasoning/thinking deltas (--show-thinking). */
  showThinking?: boolean;
  /** Disable live tool stdout/stderr streaming in TTY REPL (--no-tool-stream). */
  noToolStream?: boolean;
  /** Whether provider streaming is enabled (--no-stream sets false). */
  stream?: boolean;
  /** Optional reasoning effort level (--reasoning-effort). */
  reasoningEffort?: ReasoningEffort;
  /** Per-tool execution timeout in ms (--tool-timeout). */
  toolTimeoutMs?: number;
  toolsPath?: string;
  permsPath?: string;
  workspaceRoot?: string;
  nonInteractive?: NonInteractiveStrategy;
  riskThreshold?: RiskLevel;
  compaction?: CompactionStrategy;
  compactionKeepTurns: number;
  tokenBudgetMax?: number;
  maxTurns: number;
  /** Enable spawn_subagent tool (--subagent). */
  subagent?: boolean;
  /** Max nesting depth for subagents (--subagent-max-depth). */
  subagentMaxDepth?: number;
  /** Wall-clock timeout cap in ms for spawned subagents (--subagent-timeout). */
  subagentTimeoutMs?: number;
  /** Max USD cost budget cap per spawned subagent (--subagent-max-cost). */
  subagentMaxCostUsd?: number;
  /** Disable built-in bash tool (--no-bash). */
  noBash?: boolean;
  /** Disable built-in git tools (--no-git). */
  noGit?: boolean;
  /** Disable built-in web_fetch tool (--no-web-fetch). */
  noWebFetch?: boolean;
  /** Disable concurrent execution of read-only tools (--no-parallel-tools). */
  noParallelTools?: boolean;
  /** Number of provider retries on transient failures (--retries). */
  retries?: number;
  /** Resume the most recent session for this workspace (--continue / -c). */
  continueSession?: boolean;
  /** Resume a specific session by ID or prefix (--resume). */
  resumeSessionId?: string;
  /** Custom sessions directory (--sessions-dir). */
  sessionsDir?: string;
  /** Theme preset (--theme). */
  themePreset?: ThemePreset;
  systemPrompt?: string | null;
  /** Path to a custom prompt template file. */
  promptFile?: string;
  /** Variables to inject into prompt templates (--prompt-var). */
  promptVars?: Record<string, string>;
  /** Output style name (--output-style). */
  outputStyle?: string;
  /** Text to append to the default prompt (--append-prompt). */
  appendPrompt?: string;
  /** Disable all hooks (--no-hooks). */
  noHooks?: boolean;
  /** Disable specific hook events (--disable-hook=pre:tool). */
  disableHook?: string[];
  /** Bypass hook trust checks (--dangerously-bypass-hook-trust). */
  bypassHookTrust?: boolean;
  /** Disable telemetry (--no-telemetry). */
  noTelemetry?: boolean;
  /** Verbose telemetry logging (--telemetry-verbose). */
  telemetryVerbose?: boolean;
  /** Session budget limit in USD (--budget-session). */
  budgetSession?: number;
  /** Daily budget limit in USD (--budget-daily). */
  budgetDaily?: number;
  /** Monthly budget limit in USD (--budget-monthly). */
  budgetMonthly?: number;
  /** Budget warning threshold 0-1 (--budget-warning). */
  budgetWarning?: number;
  /** Disable budget checks (--no-budget). */
  noBudget?: boolean;
  /** Disable checkpoint tracking (--no-checkpoint). */
  noCheckpoint?: boolean;
  /** Checkpoint retention days (--checkpoint-retention). */
  checkpointRetention?: number;
  /** Checkpoint directory (--checkpoint-dir). */
  checkpointDir?: string;
  /** Enable git checkpoint (--git-checkpoint). */
  gitCheckpoint?: boolean;
  /** Disable memory loading (--no-memory). */
  noMemory?: boolean;
  /** Disable auto-memory writing (--no-auto-memory). */
  noAutoMemory?: boolean;
  configPath?: string;
  mcpServers?: McpServerFlag[];
  /** StreamingBus for real-time streaming output. Created externally. */
  streamingBus?: StreamingBus;
}

export interface StatusState {
  model: string;
  mode: string;
  contextPct: number;
  cost: number | null;
  durationMs: number;
  currentTool: string | null;
  bgTasks: number;
  turnStart: number;
  thinkingChars: number;
}

export interface MenuEntry {
  name: string;
  description: string;
}

export interface PermRule {
  action: "allow" | "deny";
  pattern: string;
  riskLevel: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  description: string;
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  riskLevel?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
}
