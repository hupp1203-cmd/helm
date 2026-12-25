#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  JsonlJournal,
  RiskLevel,
  TokenBudget,
  StreamingBus,
  type PermissionPolicy,
  type NonInteractiveStrategy,
} from "@helm/core";
import type { Provider, Message } from "@helm/core";
import {
  ScriptedProvider,
  FallbackProvider,
  AgentLoop,
  ToolRuntime,
  PermissionRuntime,
  Compaction,
  CharTokenCounter,
  ContextBuilder,
  SubagentRuntime,
  WorkspaceGuard,
  DEFAULT_RETRY_POLICY,
  createSubagentTool,
  registerFileTools,
  registerBashTool,
  registerGitTools,
  registerTaskTools,
  registerWebFetchTool,
  type CompactionStrategy,
  type MessageRecord,
} from "@helm/runtime";
import type { EvalCase } from "@helm/eval";
import { UsageTracker } from "@helm/usage";
import { MemoryStore } from "@helm/memory";
import { PromptBuilder } from "@helm/prompt";
import { VALID_THEME_PRESETS, type ThemePreset } from "../src/theme.js";
import type { McpServerFlag, ReplProviderKind } from "../src/repl.js";
import { SessionStore } from "../src/session-store.js";
import { expandFileMentions } from "../src/mentions.js";
import { scaffoldWorkspace } from "../src/init.js";

type PresetProviderKind = Exclude<ReplProviderKind, "scripted">;

const VALID_PROVIDER_KINDS: readonly ReplProviderKind[] = [
  "scripted",
  "deepseek",
  "openai",
  "openrouter",
  "ollama",
  "groq",
  "cloudbase",
  "custom",
];

const VALID_PRESET_KINDS: readonly PresetProviderKind[] = [
  "deepseek",
  "openai",
  "openrouter",
  "ollama",
  "groq",
  "cloudbase",
  "custom",
];

const READ_ONLY_BUILTINS = new Set<string>([
  "read",
  "ls",
  "glob",
  "grep",
  "git_status",
  "git_diff",
  "git_log",
  "todo_read",
  "todo_write",
]);

const EXIT_PERMISSION_DENIED = 2;
const EXIT_TIMEOUT = 124;

function isProviderKind(s: string): s is ReplProviderKind {
  return (VALID_PROVIDER_KINDS as readonly string[]).includes(s);
}

function isPresetKind(s: string): s is PresetProviderKind {
  return (VALID_PRESET_KINDS as readonly string[]).includes(s);
}

interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  riskLevel?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
}

interface ScriptLine {
  role: string;
  content: string;
  toolCalls?: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
  }>;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    reasoningTokens?: number;
  };
  finishReason?: string;
}

interface PermRule {
  action: "allow" | "deny";
  pattern: string;
  riskLevel: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  description: string;
}

const VALID_RISK_LEVELS = new Set<string>(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseRiskLevelName(level: string): RiskLevel | null {
  if (!VALID_RISK_LEVELS.has(level)) return null;
  return RiskLevel[level as keyof typeof RiskLevel];
}

function isThemePreset(s: string): s is ThemePreset {
  return (VALID_THEME_PRESETS as readonly string[]).includes(s);
}

function loadJson<T>(path: string): T {
  const fullPath = resolve(path);
  if (!existsSync(fullPath)) {
    throw new Error(`File not found: ${fullPath}`);
  }
  return JSON.parse(readFileSync(fullPath, "utf-8")) as T;
}

function loadScriptMessages(scriptPath: string): Message[] {
  const resolvedScript = resolve(scriptPath);
  if (!existsSync(resolvedScript)) {
    throw new Error(`File not found: ${resolvedScript}`);
  }
  const rawScript = readFileSync(resolvedScript, "utf-8").trim();
  if (!rawScript) {
    throw new Error(`Script file is empty: ${resolvedScript}`);
  }
  const scriptLines: ScriptLine[] = rawScript
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as ScriptLine);
  return scriptLines.map(
    (s) =>
      ({
        role: s.role,
        content: s.content,
        ...(s.toolCalls ? { toolCalls: s.toolCalls } : {}),
        ...(s.usage ? { usage: s.usage } : {}),
        ...(s.finishReason ? { finishReason: s.finishReason } : {}),
      }) as Message,
  );
}

async function readStdin(idleTimeoutMs?: number): Promise<string> {
  if (process.stdin.isTTY) return "";
  return new Promise<string>((resolveStdin) => {
    const chunks: Buffer[] = [];
    let settled = false;
    let sawData = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
      process.stdin.pause();
      resolveStdin(value);
    };

    const onData = (chunk: Buffer | string) => {
      sawData = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    };
    const onEnd = () => finish(Buffer.concat(chunks).toString("utf-8").trim());
    const onError = () => finish("");

    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("error", onError);
    process.stdin.resume();

    if (idleTimeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (!sawData) finish("");
      }, idleTimeoutMs);
      timer.unref?.();
    }
  });
}

function formatTime(): string {
  return new Date().toISOString().slice(11, 19);
}

function getHelmVersion(): string {
  for (const rel of ["../../package.json", "../package.json"]) {
    try {
      const pkg = new URL(rel, import.meta.url);
      const parsed = JSON.parse(readFileSync(pkg, "utf-8")) as { version?: string };
      if (parsed.version) return parsed.version;
    } catch {
      // try next
    }
  }
  return "0.0.0";
}

function printHelp(): void {
  console.log(`Helm CLI v${getHelmVersion()}

Usage:
  helm [repl] [flags]                                   Start interactive REPL (default)
  helm ask "<prompt>" [flags]                           Headless one-shot prompt execution
  helm -p|--print "<prompt>" [flags]                    Alias for helm ask (also reads piped stdin)
  helm sessions [list|show|delete|export] [flags]       Manage saved sessions
  helm doctor [--json] [--workspace=<dir>]              Check environment, keys, and config health
  helm init [--force] [--workspace=<dir>]               Scaffold .helm/settings.json and memory template
  helm run <tools.json> <script.jsonl> <perms.json> [runId] [flags]
  helm plugin <add <pkg> | list | remove <name>>        Manage installed plugins
  helm replay <journal.jsonl> [--stats] [--timeline] [--json] [--filter=<type>] [--run-id=<id>]
  helm eval <suite.json> [--json] [--concurrency=<n>]   Run an evaluation suite

Global flags:
  -h, --help                                            Show this help message
  -v, --version                                         Show version number

Provider flags (REPL & ask):
  --provider=<scripted|deepseek|openai|openrouter|ollama|groq|cloudbase|custom>
  --fallback-provider=<deepseek|openai|openrouter|ollama|groq|cloudbase|custom>
  --fallback-model=<name>                               Model override for fallback provider
  --model=<name>                                        Model identifier (supports [1m]/[200k] suffix)
  --api-key=<key>                                       API key (overrides provider env var)
  --base-url=<url>                                      Custom OpenAI-compatible base URL
  --max-tokens=<n>                                      Max output tokens per response (default: 16384)
  --script=<script.jsonl>                               Script JSONL file for scripted ask mode
  --retries=<n>                                         Retries on transient provider failures (default: 2)

Session & tool flags (REPL & ask):
  -c, --continue                                        Resume latest session for workspace
  --resume=<id>                                         Resume specific session by ID or prefix
  --sessions-dir=<dir>                                  Custom sessions directory
  --tools=<tools.json>                                  Custom tool definitions file
  --perms=<perms.json>                                  Permission rules file
  --workspace=<dir>                                     Workspace root directory
  --non-interactive=<auto-approve|auto-deny|risk-threshold>
  --risk-threshold=<LOW|MEDIUM|HIGH|CRITICAL>
  --max-turns=<n>
  --token-budget=<n>                                    Context window token budget
  --budget-mode=<context-window|cumulative>             Budget enforcement mode (default: context-window)
  --show-thinking | --no-thinking                       Stream live reasoning deltas (default: off)
  --timeout=<ms>                                        Wall-clock timeout (ask/run)
  --subagent                                            Enable spawn_subagent tool
  --subagent-max-depth=<n>                              Max subagent nesting depth
  --no-bash                                             Disable built-in bash tool
  --no-git                                              Disable built-in git tools
  --no-web-fetch                                        Disable built-in web_fetch tool
  --no-parallel-tools                                   Run read-only tools sequentially

Ask output flags:
  --output-format=<text|json|stream-json>               Output format (default: text)
  --json                                                Alias for --output-format=json

REPL-only flags:
  --compaction=<summarize|truncate>
  --compaction-keep-turns=<n>
  --theme=<dark|light|high-contrast|no-color>           UI color theme
  --system-prompt=<text> | --no-system-prompt
  --prompt-file=<path> | --prompt-var=<key=value> | --output-style=<name> | --append-prompt=<text>
  --mcp-server=<name>=<command> | --mcp-config=<mcp.json>
  --no-hooks | --disable-hook=<event> | --dangerously-bypass-hook-trust
  --no-telemetry | --telemetry-verbose
  --budget-session=<usd> | --budget-daily=<usd> | --budget-monthly=<usd> | --budget-warning=<0..1> | --no-budget
  --no-memory | --no-auto-memory
  --no-checkpoint | --checkpoint-retention=<days> | --checkpoint-dir=<dir> | --git-checkpoint

Batch flags (helm run):
  --non-interactive=<auto-approve|auto-deny|risk-threshold>
  --risk-threshold=<LOW|MEDIUM|HIGH|CRITICAL>
  --compaction=<summarize|truncate>
  --compaction-keep-turns=<n>
  --token-budget=<n>
  --subagent
  --subagent-script=<path.jsonl>
  --subagent-max-depth=<n>
  --timeout=<ms>
  --turn-delay-ms=<ms>`);
}

/** Load --mcp-config JSON file (stdio and HTTP/SSE/Streamable HTTP servers) → McpServerFlag[]. */
function loadMcpConfig(configPath: string): McpServerFlag[] {
  const cfg = loadJson<unknown>(configPath);
  if (!isPlainObject(cfg) || !isPlainObject(cfg.mcpServers)) {
    throw new Error("Invalid mcp-config: expected top-level plain object \"mcpServers\"");
  }
  const result: McpServerFlag[] = [];
  for (const [name, raw] of Object.entries(cfg.mcpServers)) {
    if (!isPlainObject(raw)) {
      throw new Error(`Invalid MCP server "${name}": expected an object`);
    }
    const riskLevel = typeof raw.riskLevel === "string" ? raw.riskLevel : undefined;
    if (riskLevel !== undefined && !VALID_RISK_LEVELS.has(riskLevel)) {
      throw new Error(`Invalid riskLevel "${riskLevel}" for MCP server "${name}"`);
    }
    const timeoutMs =
      typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
        ? raw.timeoutMs
        : undefined;

    if (raw.transport === "sse" || raw.transport === "streamableHttp") {
      if (typeof raw.url !== "string" || !raw.url.trim()) {
        throw new Error(`MCP HTTP server "${name}" requires a non-empty "url" string`);
      }
      const headers = isPlainObject(raw.headers)
        ? Object.fromEntries(
            Object.entries(raw.headers).filter(([, v]) => typeof v === "string") as Array<[string, string]>,
          )
        : undefined;
      result.push({
        name,
        transport: raw.transport,
        url: raw.url,
        headers,
        timeoutMs,
        riskLevel: riskLevel as McpServerFlag["riskLevel"],
      });
    } else {
      if (typeof raw.command !== "string" || !raw.command.trim()) {
        throw new Error(`MCP stdio server "${name}" requires a non-empty "command" string`);
      }
      const args = Array.isArray(raw.args)
        ? raw.args.filter((a): a is string => typeof a === "string")
        : undefined;
      const env = isPlainObject(raw.env)
        ? Object.fromEntries(
            Object.entries(raw.env).filter(([, v]) => typeof v === "string") as Array<[string, string]>,
          )
        : undefined;
      result.push({
        name,
        transport: "stdio",
        command: raw.command,
        args,
        env,
        timeoutMs,
        riskLevel: riskLevel as McpServerFlag["riskLevel"],
      });
    }
  }
  return result;
}

const VALID_STRATEGIES: NonInteractiveStrategy[] = [
  "auto-approve",
  "auto-deny",
  "risk-threshold",
];

function isNonInteractiveStrategy(
  s: string,
): s is NonInteractiveStrategy {
  return (VALID_STRATEGIES as string[]).includes(s);
}

// ── Config file: ~/.helm/settings.json (like ~/.claude/settings.json) ──────

type BudgetMode = "context-window" | "cumulative";

function isBudgetMode(s: string): s is BudgetMode {
  return s === "context-window" || s === "cumulative";
}

interface HelmSettings {
  provider?: ReplProviderKind;
  fallbackProvider?: PresetProviderKind;
  fallbackModel?: string;
  model?: string;
  /** API key inline. */
  apiKey?: string;
  baseUrl?: string;
  /** Max output tokens per model response. */
  maxTokens?: number;
  /** System prompt. null = no system message. Omit = auto-derived. */
  systemPrompt?: string | null;
  tools?: string;
  perms?: string;
  workspace?: string;
  sessionsDir?: string;
  nonInteractive?: "auto-approve" | "auto-deny" | "risk-threshold";
  riskThreshold?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  compaction?: "summarize" | "truncate";
  compactionKeepTurns?: number;
  tokenBudget?: number;
  budgetMode?: BudgetMode;
  showThinking?: boolean;
  maxTurns?: number;
  theme?: ThemePreset;
  noBash?: boolean;
  noGit?: boolean;
  noWebFetch?: boolean;
  noParallelTools?: boolean;
  retries?: number;
  subagent?: boolean;
  subagentMaxDepth?: number;
}

/** Pre-scan CLI args for `--workspace=<dir>` so settings.json loads from the target workspace. */
function extractWorkspaceArg(args: readonly string[]): string | undefined {
  let ws: string | undefined;
  for (const arg of args) {
    if (arg.startsWith("--workspace=")) {
      const val = arg.slice("--workspace=".length).trim();
      if (val) ws = val;
    }
  }
  return ws;
}

function loadSettings(workspaceDir?: string): { settings: HelmSettings; path?: string } {
  const home = homedir();
  const baseDir = workspaceDir ? resolve(workspaceDir) : process.cwd();
  const candidates = Array.from(
    new Set([
      resolve(baseDir, ".helm", "settings.json"),
      resolve(home, ".helm", "settings.json"),
      // Backward-compat
      resolve(baseDir, ".helmrc.json"),
      resolve(home, ".helmrc.json"),
    ]),
  );
  for (const p of candidates) {
    try {
      if (existsSync(p)) {
        const parsed: unknown = JSON.parse(readFileSync(p, "utf-8"));
        if (isPlainObject(parsed)) {
          return { settings: parsed as HelmSettings, path: p };
        }
      }
    } catch {
      // Non-fatal
    }
  }
  return { settings: {} };
}

function parseNonNegativeBudget(flagName: string, raw: string): number {
  const v = Number(raw);
  if (!raw.trim() || !Number.isFinite(v) || v < 0) {
    console.error(`Invalid ${flagName}: ${raw}. Must be a finite non-negative number.`);
    process.exit(1);
  }
  return v;
}

function parsePositiveIntFlag(flagName: string, raw: string): number {
  const trimmed = raw.trim();
  const v = Number(trimmed);
  if (!trimmed || !Number.isFinite(v) || !Number.isInteger(v) || v <= 0) {
    console.error(`Invalid ${flagName}: ${raw}. Must be a positive integer.`);
    process.exit(1);
  }
  return v;
}

async function buildProvider(opts: {
  providerKind: ReplProviderKind;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  maxTokens?: number;
  fallbackProvider?: PresetProviderKind;
  fallbackModel?: string;
  scriptPath?: string;
  streamingBus?: StreamingBus;
  allowModuleFallback?: boolean;
}): Promise<{
  provider: Provider;
  providerName: string;
  model: string;
  rawModel?: string;
  contextWindowHint?: number;
  maxTokens?: number;
  baseUrl?: string;
  onSwitchModel?: (model: string) => void;
  getMaxTokens?: () => number | undefined;
  onSetMaxTokens?: (maxTokens: number) => void;
}> {
  if (opts.providerKind === "scripted") {
    const messages = opts.scriptPath ? loadScriptMessages(opts.scriptPath) : [];
    const scripted = new ScriptedProvider(messages);
    return {
      provider: scripted,
      providerName: "scripted",
      model: opts.model ?? "scripted",
      rawModel: opts.model ?? "scripted",
      maxTokens: opts.maxTokens,
      baseUrl: opts.baseUrl,
    };
  }

  let mod: typeof import("@helm/provider-deepseek");
  try {
    mod = await import("@helm/provider-deepseek");
  } catch (err) {
    if (opts.allowModuleFallback) {
      console.error(
        `Failed to load @helm/provider-deepseek (${err instanceof Error ? err.message : String(err)}). Falling back to ScriptedProvider.`,
      );
      return {
        provider: new ScriptedProvider([]),
        providerName: "scripted (fallback)",
        model: opts.model ?? "scripted (fallback)",
        rawModel: opts.model ?? "scripted (fallback)",
        maxTokens: opts.maxTokens,
        baseUrl: opts.baseUrl,
      };
    }
    throw new Error(
      `Failed to load @helm/provider-deepseek: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const resolvedPrimary = mod.resolvePresetConfig(opts.providerKind, {
    apiKey: opts.apiKey,
    model: opts.model,
    baseURL: opts.baseUrl,
    maxTokens: opts.maxTokens,
  });
  const primary = mod.createProviderFromPreset(opts.providerKind, {
    apiKey: opts.apiKey,
    model: opts.model,
    baseURL: opts.baseUrl,
    maxTokens: opts.maxTokens,
    streamingBus: opts.streamingBus,
  });
  const activeModel = primary.getModel();

  if (opts.fallbackProvider) {
    const fallback = mod.createProviderFromPreset(opts.fallbackProvider, {
      model: opts.fallbackModel,
      maxTokens: opts.maxTokens,
      streamingBus: opts.streamingBus,
    });
    const wrapped = new FallbackProvider([primary, fallback]);
    return {
      provider: wrapped,
      providerName: `${activeModel} (fallback: ${opts.fallbackProvider}/${fallback.getModel()})`,
      model: activeModel,
      rawModel: primary.getRawModel(),
      contextWindowHint: primary.getContextWindowHint() ?? resolvedPrimary.contextWindowHint,
      maxTokens: primary.getMaxTokens(),
      baseUrl: resolvedPrimary.baseURL,
      onSwitchModel: (nextModel: string) => primary.setModel(nextModel),
      getMaxTokens: () => primary.getMaxTokens(),
      onSetMaxTokens: (n: number) => {
        primary.setMaxTokens(n);
        fallback.setMaxTokens(n);
      },
    };
  }

  return {
    provider: primary,
    providerName: activeModel,
    model: activeModel,
    rawModel: primary.getRawModel(),
    contextWindowHint: primary.getContextWindowHint() ?? resolvedPrimary.contextWindowHint,
    maxTokens: primary.getMaxTokens(),
    baseUrl: resolvedPrimary.baseURL,
    onSwitchModel: (nextModel: string) => primary.setModel(nextModel),
    getMaxTokens: () => primary.getMaxTokens(),
    onSetMaxTokens: (n: number) => primary.setMaxTokens(n),
  };
}

// ── REPL argument parsing ─────────────────────────────────────────────────

function parseReplArgs(
  args: string[],
  base: HelmSettings = {},
): {
  providerKind: ReplProviderKind;
  fallbackProvider?: PresetProviderKind;
  fallbackModel?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  maxTokens?: number;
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
} {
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
      const v = Number(arg.slice("--compaction-keep-turns=".length));
      if (!Number.isInteger(v) || v < 1) {
        console.error(`Invalid --compaction-keep-turns: ${arg}. Must be an integer >= 1.`);
        process.exit(1);
      }
      compactionKeepTurns = v;
    } else if (arg.startsWith("--token-budget=")) {
      const v = Number(arg.slice("--token-budget=".length));
      if (!Number.isFinite(v) || v <= 0) {
        console.error(`Invalid --token-budget: ${arg}. Must be a positive number.`);
        process.exit(1);
      }
      tokenBudgetMax = v;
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
      const v = Number(arg.slice("--max-turns=".length));
      if (!Number.isInteger(v) || v < 1) {
        console.error(`Invalid --max-turns: ${arg}. Must be an integer >= 1.`);
        process.exit(1);
      }
      maxTurns = v;
    } else if (arg.startsWith("--retries=")) {
      const v = Number(arg.slice("--retries=".length));
      if (!Number.isInteger(v) || v < 0) {
        console.error(`Invalid --retries: ${arg}. Must be an integer >= 0.`);
        process.exit(1);
      }
      retries = v;
    } else if (arg === "--subagent") {
      subagent = true;
    } else if (arg.startsWith("--subagent-max-depth=")) {
      const v = Number(arg.slice("--subagent-max-depth=".length));
      if (!Number.isInteger(v) || v < 1) {
        console.error(`Invalid --subagent-max-depth: ${arg}. Must be an integer >= 1.`);
        process.exit(1);
      }
      subagentMaxDepth = v;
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
        console.error(`Invalid --theme: ${preset}. Must be one of: ${VALID_THEME_PRESETS.join(", ")}.`);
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
      const v = Number(arg.slice("--checkpoint-retention=".length));
      if (!Number.isInteger(v) || v < 1) {
        console.error(`Invalid --checkpoint-retention: ${arg}. Must be an integer >= 1.`);
        process.exit(1);
      }
      checkpointRetention = v;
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

async function runAskMode(rawArgs: string[], base: HelmSettings): Promise<void> {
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
  let tokenBudgetMax: number | undefined = base.tokenBudget;
  let budgetMode: BudgetMode =
    base.budgetMode && isBudgetMode(base.budgetMode) ? base.budgetMode : "context-window";
  let showThinking = base.showThinking ?? false;
  let scriptPath: string | undefined;
  let workspaceRoot: string = resolve(base.workspace ?? process.cwd());
  let sessionsDir: string | undefined = base.sessionsDir;
  let continueSession = false;
  let resumeSessionId: string | undefined;
  let toolsPath: string | undefined = base.tools;
  let permsPath: string | undefined = base.perms;
  let systemPrompt: string | null | undefined = base.systemPrompt;
  let nonInteractive: NonInteractiveStrategy | undefined =
    base.nonInteractive && isNonInteractiveStrategy(base.nonInteractive)
      ? base.nonInteractive
      : undefined;
  let riskThreshold: RiskLevel | undefined = base.riskThreshold
    ? (parseRiskLevelName(base.riskThreshold) ?? undefined)
    : undefined;
  let maxTurns = base.maxTurns ?? 20;
  let timeoutMs: number | undefined;
  let noBash = base.noBash ?? false;
  let noGit = base.noGit ?? false;
  let noWebFetch = base.noWebFetch ?? false;
  let noParallelTools = base.noParallelTools ?? false;
  let retries = base.retries ?? 2;
  let subagent = base.subagent ?? false;
  let subagentMaxDepth = base.subagentMaxDepth ?? 3;
  let outputFormat: "text" | "json" | "stream-json" = "text";
  const promptParts: string[] = [];

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!;
    if (i === 0 && arg === "ask") continue;
    if (arg === "--help" || arg === "-h") {
      printHelp();
      return;
    } else if (arg === "-p" || arg === "--print") {
      const next = rawArgs[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        promptParts.push(next);
        i++;
      }
    } else if (arg.startsWith("--print=")) {
      promptParts.push(arg.slice("--print=".length));
    } else if (arg.startsWith("-p=")) {
      promptParts.push(arg.slice("-p=".length));
    } else if (arg === "--json") {
      outputFormat = "json";
    } else if (arg.startsWith("--output-format=")) {
      const fmt = arg.slice("--output-format=".length);
      if (fmt !== "text" && fmt !== "json" && fmt !== "stream-json") {
        console.error(`Invalid --output-format: ${fmt}. Must be text, json, or stream-json.`);
        process.exit(1);
      }
      outputFormat = fmt;
    } else if (arg.startsWith("--provider=")) {
      const p = arg.slice("--provider=".length);
      if (!isProviderKind(p)) {
        console.error(`Invalid --provider: ${p}. Must be one of: ${VALID_PROVIDER_KINDS.join(", ")}.`);
        process.exit(1);
      }
      providerKind = p;
    } else if (arg.startsWith("--fallback-provider=")) {
      const p = arg.slice("--fallback-provider=".length);
      if (!isPresetKind(p)) {
        console.error(`Invalid --fallback-provider: ${p}. Must be one of: ${VALID_PRESET_KINDS.join(", ")}.`);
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
    } else if (arg.startsWith("--token-budget=")) {
      const v = Number(arg.slice("--token-budget=".length));
      if (!Number.isFinite(v) || v <= 0) {
        console.error(`Invalid --token-budget: ${arg}. Must be a positive number.`);
        process.exit(1);
      }
      tokenBudgetMax = v;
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
    } else if (arg.startsWith("--script=")) {
      scriptPath = arg.slice("--script=".length);
    } else if (arg.startsWith("--workspace=")) {
      workspaceRoot = resolve(arg.slice("--workspace=".length));
    } else if (arg.startsWith("--sessions-dir=")) {
      sessionsDir = arg.slice("--sessions-dir=".length);
    } else if (arg === "--continue" || arg === "-c") {
      continueSession = true;
    } else if (arg.startsWith("--resume=")) {
      resumeSessionId = arg.slice("--resume=".length);
    } else if (arg.startsWith("--tools=")) {
      toolsPath = arg.slice("--tools=".length);
    } else if (arg.startsWith("--perms=")) {
      permsPath = arg.slice("--perms=".length);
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
    } else if (arg.startsWith("--max-turns=")) {
      const v = Number(arg.slice("--max-turns=".length));
      if (!Number.isInteger(v) || v < 1) {
        console.error(`Invalid --max-turns: ${arg}. Must be an integer >= 1.`);
        process.exit(1);
      }
      maxTurns = v;
    } else if (arg.startsWith("--timeout=")) {
      const v = Number(arg.slice("--timeout=".length));
      if (!Number.isFinite(v) || v <= 0) {
        console.error(`Invalid --timeout: ${arg}. Must be a positive number.`);
        process.exit(1);
      }
      timeoutMs = v;
    } else if (arg.startsWith("--retries=")) {
      const v = Number(arg.slice("--retries=".length));
      if (!Number.isInteger(v) || v < 0) {
        console.error(`Invalid --retries: ${arg}. Must be an integer >= 0.`);
        process.exit(1);
      }
      retries = v;
    } else if (arg === "--no-bash") {
      noBash = true;
    } else if (arg === "--no-git") {
      noGit = true;
    } else if (arg === "--no-web-fetch") {
      noWebFetch = true;
    } else if (arg === "--no-parallel-tools") {
      noParallelTools = true;
    } else if (arg === "--subagent") {
      subagent = true;
    } else if (arg.startsWith("--subagent-max-depth=")) {
      const v = Number(arg.slice("--subagent-max-depth=".length));
      if (!Number.isInteger(v) || v < 1) {
        console.error(`Invalid --subagent-max-depth: ${arg}. Must be an integer >= 1.`);
        process.exit(1);
      }
      subagentMaxDepth = v;
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag for ask: ${arg}. Run "helm --help" for usage.`);
      process.exit(1);
    } else {
      promptParts.push(arg);
    }
  }

  if (nonInteractive === "risk-threshold" && riskThreshold === undefined) {
    console.error(
      "--non-interactive=risk-threshold requires --risk-threshold=<LOW|MEDIUM|HIGH|CRITICAL>",
    );
    process.exit(1);
  }

  const argPrompt = promptParts.join(" ").trim();
  const stdinPrompt = await readStdin(argPrompt ? 100 : undefined);
  const rawPrompt = [argPrompt, stdinPrompt].filter(Boolean).join("\n\n").trim();
  if (!rawPrompt) {
    console.error('Usage: helm ask "<prompt>" [flags]  (or pipe stdin into helm -p)');
    process.exit(1);
  }

  const streamingBus = new StreamingBus();
  let wroteThinking = false;
  let unsubscribeThinking: (() => void) | undefined;
  if (showThinking && outputFormat === "text") {
    unsubscribeThinking = streamingBus.on((ev) => {
      if (ev.type === "thinking_delta") {
        wroteThinking = true;
        process.stderr.write(ev.text);
      } else if (ev.type === "text_delta" && wroteThinking) {
        process.stderr.write("\n");
        wroteThinking = false;
      }
    });
  }

  const built = await buildProvider({
    providerKind,
    model,
    apiKey,
    baseUrl,
    maxTokens,
    fallbackProvider,
    fallbackModel,
    scriptPath,
    streamingBus,
    allowModuleFallback: false,
  });

  if (tokenBudgetMax === undefined && built.contextWindowHint !== undefined) {
    tokenBudgetMax = built.contextWindowHint;
  }

  const permissionRuntime = new PermissionRuntime();
  if (permsPath) {
    const permRules = loadJson<PermRule[]>(permsPath);
    for (const rule of permRules) {
      const parsedRisk = parseRiskLevelName(rule.riskLevel);
      if (parsedRisk === null) {
        throw new Error(`Invalid permission rule riskLevel "${rule.riskLevel}" for pattern "${rule.pattern}"`);
      }
      if (rule.action === "deny") {
        permissionRuntime.deny({ pattern: rule.pattern, riskLevel: parsedRisk, description: rule.description });
      } else {
        permissionRuntime.allow({ pattern: rule.pattern, riskLevel: parsedRisk, description: rule.description });
      }
    }
  }

  const permissionPolicy: PermissionPolicy = {
    strategy: nonInteractive ?? "auto-deny",
    riskThreshold,
  };

  const toolRuntime = new ToolRuntime(permissionRuntime, permissionPolicy);
  let workspaceGuard: WorkspaceGuard;
  if (toolsPath) {
    workspaceGuard = new WorkspaceGuard(workspaceRoot);
    const toolDefs = loadJson<ToolDef[]>(toolsPath);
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
        async execute(args: Record<string, unknown>) {
          return JSON.stringify(Object.entries(args).map(([k, v]) => `${k}=${v}`));
        },
      });
    }
  } else {
    workspaceGuard = registerFileTools(toolRuntime, workspaceRoot);
    if (!noBash) registerBashTool(toolRuntime, workspaceRoot);
    if (!noGit) registerGitTools(toolRuntime, workspaceRoot, workspaceGuard);
    registerTaskTools(toolRuntime);
    if (!noWebFetch) registerWebFetchTool(toolRuntime);
    if (!permsPath) {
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

  const runId = `ask-${Date.now()}`;
  const journalPath = join(tmpdir(), `helm-${runId}.jsonl`);
  const journal = new JsonlJournal(journalPath);
  await journal.open();

  const sigintController = new AbortController();
  const onSigint = () => {
    if (!sigintController.signal.aborted) {
      sigintController.abort();
    }
  };
  process.on("SIGINT", onSigint);

  if (subagent) {
    const subagentRuntime = new SubagentRuntime({
      provider: built.provider,
      journalPath,
      toolRuntime,
      permissionRuntime,
      permissionPolicy,
      maxDepth: subagentMaxDepth,
      signal: sigintController.signal,
    });
    toolRuntime.register(createSubagentTool(subagentRuntime, runId, 0));
  }

  const sessionStore = new SessionStore(sessionsDir);
  let sessionId = runId;
  let createdAt = new Date().toISOString();
  let priorTurns = 0;

  const promptBuilder = PromptBuilder.create()
    .withProvider(providerKind)
    .registerBuiltins({
      agentName: "Helm",
      providerName: built.providerName,
      modelName: built.model,
      toolCount: toolRuntime.getToolNames().length,
    });
  if (systemPrompt !== undefined) {
    promptBuilder.setSystemPromptOverride(systemPrompt);
  }
  const builtPrompt = promptBuilder.build();
  const sysMsg: MessageRecord | null = builtPrompt.content
    ? { role: "system", content: builtPrompt.content }
    : null;

  let history: MessageRecord[] = sysMsg ? [{ ...sysMsg }] : [];
  if (resumeSessionId || continueSession) {
    let loaded = null;
    try {
      loaded = resumeSessionId
        ? sessionStore.load(resumeSessionId)
        : sessionStore.latest(workspaceRoot);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.off("SIGINT", onSigint);
      unsubscribeThinking?.();
      await journal.close();
      process.exit(1);
    }
    if (loaded) {
      sessionId = loaded.id;
      createdAt = loaded.createdAt;
      priorTurns = loaded.turnCount;
      if (loaded.messages.length > 0) {
        history =
          sysMsg && loaded.messages[0]?.role !== "system"
            ? [{ ...sysMsg }, ...loaded.messages]
            : [...loaded.messages];
      }
    } else if (resumeSessionId) {
      console.error(`Session "${resumeSessionId}" not found.`);
      process.off("SIGINT", onSigint);
      unsubscribeThinking?.();
      await journal.close();
      process.exit(1);
    }
  }

  const mentionRes = expandFileMentions(rawPrompt, workspaceGuard);
  for (const w of mentionRes.warnings) {
    console.error(`[warn] ${w}`);
  }

  const toolCalls: string[] = [];
  let runTurns = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  let totalReasoningTokens = 0;
  let lastErrorMessage: string | null = null;
  const usageTracker = new UsageTracker(providerKind, built.model, { enabled: true });

  const originalAppend = journal.append.bind(journal) as (event: Record<string, unknown>) => Promise<void>;
  journal.append = async (event) => {
    if (event.type === "turn:start") {
      runTurns++;
    } else if (event.type === "tool:call" && typeof event.toolName === "string") {
      toolCalls.push(event.toolName);
    } else if (event.type === "error" && typeof event.message === "string") {
      lastErrorMessage = event.message;
    }
    if (outputFormat === "stream-json") {
      console.log(JSON.stringify(event));
    }
    await originalAppend(event);
  };

  const retryPolicy =
    providerKind !== "scripted" && retries > 0
      ? { ...DEFAULT_RETRY_POLICY, maxAttempts: retries + 1 }
      : undefined;

  const tokenBudget = new TokenBudget(tokenBudgetMax ?? 128_000);
  const contextBuilder = new ContextBuilder(new CharTokenCounter());

  let result: Awaited<ReturnType<AgentLoop["run"]>>;
  try {
    const loop = new AgentLoop(built.provider, toolRuntime, journal, {
      maxTurns,
      signal: sigintController.signal,
      maxDurationMs: timeoutMs,
      tokenBudget,
      budgetMode,
      contextBuilder,
      maxCompactionsPerRun: 5,
      streamingBus,
      parallelReadOnlyTools: !noParallelTools,
      ...(retryPolicy ? { retryPolicy } : {}),
      resolveUsageMeta: (usage) => {
        totalInputTokens += usage.inputTokens;
        totalOutputTokens += usage.outputTokens;
        totalCachedTokens += usage.cachedTokens ?? 0;
        totalReasoningTokens += usage.reasoningTokens ?? 0;
        const deltaCost = usageTracker.recordTokens({
          input_tokens: usage.inputTokens,
          cached_tokens: usage.cachedTokens ?? 0,
          output_tokens: usage.outputTokens,
          reasoning_tokens: usage.reasoningTokens ?? 0,
        });
        return {
          provider: providerKind,
          model: built.model,
          costUsd: deltaCost.total_cost,
        };
      },
    });
    result = await loop.run(runId, mentionRes.expandedPrompt, history);
  } finally {
    process.off("SIGINT", onSigint);
    if (wroteThinking) {
      process.stderr.write("\n");
      wroteThinking = false;
    }
    unsubscribeThinking?.();
    await journal.close();
  }

  const newMessages = result.messages.slice(history.length);
  const lastAssistant = [...newMessages]
    .reverse()
    .find((m) => m.role === "assistant" && m.content);
  const response = lastAssistant?.content ?? "";
  const costUsd = usageTracker.getSessionCost().total_cost;
  const totalTurns = priorTurns + runTurns;

  sessionStore.save({
    id: sessionId,
    title: rawPrompt.replace(/\s+/g, " ").trim().slice(0, 60) || sessionId,
    workspaceRoot,
    provider: providerKind,
    model: built.model,
    createdAt,
    updatedAt: new Date().toISOString(),
    turnCount: totalTurns,
    costUsd,
    messages: result.messages,
  });

  const payload = {
    sessionId,
    provider: providerKind,
    model: built.model,
    response,
    turns: runTurns,
    toolCalls,
    usage: {
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      cachedTokens: totalCachedTokens,
      reasoningTokens: totalReasoningTokens,
      costUsd,
    },
    exitCode: result.exitCode,
    permissionDenied: result.permissionDenied,
    truncated: Boolean(result.truncated),
    error: result.exitCode !== 0 ? lastErrorMessage : null,
    cancelled: result.cancelled ?? null,
  };

  if (outputFormat === "json") {
    console.log(JSON.stringify(payload, null, 2));
  } else if (outputFormat === "stream-json") {
    console.log(JSON.stringify({ type: "ask:result", ...payload }));
  } else {
    if (response) {
      console.log(response);
      if (result.truncated) {
        console.error(
          "[warn] Response truncated (finish_reason=length). Increase --max-tokens to get the full response.",
        );
      }
    } else if (result.exitCode !== 0) {
      console.error(
        lastErrorMessage
          ? `Error: ${lastErrorMessage}`
          : `Error: ask run failed with exit code ${result.exitCode}`,
      );
    }
  }

  if (result.cancelled?.reason === "timeout") {
    process.exit(EXIT_TIMEOUT);
  }
  if (result.permissionDenied) {
    process.exit(EXIT_PERMISSION_DENIED);
  }
  if (result.exitCode !== 0) {
    process.exit(result.exitCode);
  }
}

function runSessionsCommand(args: string[]): void {
  let subcmd: string | undefined;
  let targetId: string | undefined;
  let sessionsDir: string | undefined;
  let asJson = false;
  let exportFormat: "md" | "json" = "md";

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: helm sessions [list|show <id>|delete <id>|export <id> [--format=md|json]] [--sessions-dir=<dir>] [--json]",
      );
      return;
    } else if (arg === "--json") {
      asJson = true;
    } else if (arg.startsWith("--sessions-dir=")) {
      sessionsDir = arg.slice("--sessions-dir=".length);
    } else if (arg.startsWith("--format=")) {
      const f = arg.slice("--format=".length);
      if (f !== "md" && f !== "json") {
        console.error(`Invalid --format: ${f}. Must be md or json.`);
        process.exit(1);
      }
      exportFormat = f;
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag for sessions: ${arg}`);
      process.exit(1);
    } else if (!subcmd) {
      subcmd = arg;
    } else if (!targetId) {
      targetId = arg;
    } else {
      console.error(`Unexpected argument for sessions: ${arg}`);
      process.exit(1);
    }
  }

  const store = new SessionStore(sessionsDir);
  const action = subcmd ?? "list";

  if (action === "list") {
    const entries = store.list();
    if (asJson) {
      console.log(JSON.stringify(entries, null, 2));
      return;
    }
    if (entries.length === 0) {
      console.log("No saved sessions.");
      return;
    }
    console.log(`Saved sessions (${entries.length}):`);
    for (const e of entries) {
      console.log(
        `  ${e.id}  ${e.turnCount} turn(s)  $${e.costUsd.toFixed(6)}  ${e.title}  (${e.updatedAt})`,
      );
    }
    return;
  }

  if (!targetId) {
    console.error(`Usage: helm sessions ${action} <id>`);
    process.exit(1);
  }

  if (action === "show") {
    const session = store.load(targetId);
    if (!session) {
      console.error(`Session "${targetId}" not found.`);
      process.exit(1);
    }
    if (asJson) {
      console.log(JSON.stringify(session, null, 2));
    } else {
      console.log(store.formatMarkdown(session));
    }
    return;
  }

  if (action === "export") {
    const session = store.load(targetId);
    if (!session) {
      console.error(`Session "${targetId}" not found.`);
      process.exit(1);
    }
    if (exportFormat === "json" || asJson) {
      console.log(JSON.stringify(session, null, 2));
    } else {
      console.log(store.formatMarkdown(session));
    }
    return;
  }

  if (action === "delete") {
    const deleted = store.remove(targetId);
    if (!deleted) {
      console.error(`Session "${targetId}" not found.`);
      process.exit(1);
    }
    console.log(`Deleted session "${targetId}".`);
    return;
  }

  console.error(`Unknown sessions subcommand: ${action}`);
  process.exit(1);
}

async function runDoctorCommand(args: string[]): Promise<void> {
  let asJson = false;
  let workspaceRoot = process.cwd();
  let sessionsDir: string | undefined;

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: helm doctor [--json] [--workspace=<dir>] [--sessions-dir=<dir>]");
      return;
    } else if (arg === "--json") {
      asJson = true;
    } else if (arg.startsWith("--workspace=")) {
      workspaceRoot = resolve(arg.slice("--workspace=".length));
    } else if (arg.startsWith("--sessions-dir=")) {
      sessionsDir = arg.slice("--sessions-dir=".length);
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag for doctor: ${arg}`);
      process.exit(1);
    }
  }

  const resolvedWs = resolve(workspaceRoot);
  const nodeVersion = process.version;
  const nodeMajor = Number.parseInt(nodeVersion.slice(1).split(".")[0] ?? "0", 10);

  let gitAvailable = false;
  let gitVersion: string | null = null;
  try {
    gitVersion = execFileSync("git", ["--version"], { encoding: "utf-8", timeout: 5000 }).trim();
    gitAvailable = true;
  } catch {
    gitAvailable = false;
  }

  const { path: settingsPath } = loadSettings(resolvedWs);

  const cloudbaseHasKey = Boolean(process.env.CLOUDBASE_API_KEY);
  const cloudbaseHasBaseUrl = Boolean(process.env.CLOUDBASE_BASE_URL || process.env.CLOUDBASE_ENV_ID);
  const customHasBaseUrl = Boolean(process.env.HELM_BASE_URL || process.env.OPENAI_BASE_URL);
  const customHasApiKey = Boolean(process.env.HELM_API_KEY || process.env.OPENAI_API_KEY);

  const providers = {
    deepseek: { env: "DEEPSEEK_API_KEY", configured: Boolean(process.env.DEEPSEEK_API_KEY) },
    openai: { env: "OPENAI_API_KEY", configured: Boolean(process.env.OPENAI_API_KEY) },
    openrouter: { env: "OPENROUTER_API_KEY", configured: Boolean(process.env.OPENROUTER_API_KEY) },
    groq: { env: "GROQ_API_KEY", configured: Boolean(process.env.GROQ_API_KEY) },
    cloudbase: {
      env: "CLOUDBASE_API_KEY",
      baseUrlEnv: "CLOUDBASE_BASE_URL | CLOUDBASE_ENV_ID",
      hasApiKey: cloudbaseHasKey,
      hasBaseUrl: cloudbaseHasBaseUrl,
      configured: cloudbaseHasKey && cloudbaseHasBaseUrl,
    },
    custom: {
      env: "HELM_BASE_URL | HELM_API_KEY",
      hasBaseUrl: customHasBaseUrl,
      hasApiKey: customHasApiKey,
      configured: customHasBaseUrl,
    },
    ollama: { env: null, configured: true, note: "local server http://localhost:11434/v1 (no API key required)" },
  };

  let hooksCount = 0;
  let hooksPath: string | null = null;
  for (const candidate of [
    join(resolvedWs, ".helm", "hooks.json"),
    join(homedir(), ".helm", "hooks.json"),
  ]) {
    if (existsSync(candidate)) {
      hooksPath = candidate;
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf-8")) as { hooks?: Record<string, unknown[]> };
        if (isPlainObject(parsed.hooks)) {
          hooksCount = Object.values(parsed.hooks).reduce(
            (sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0),
            0,
          );
        }
      } catch {
        // leave 0
      }
      break;
    }
  }

  const memStore = new MemoryStore({ projectDir: join(resolvedWs, ".helm", "memory") });
  memStore.load();
  const memorySummary = memStore.summary();

  const { listInstalledPlugins } = await import("@helm/plugin");
  const pluginsCount = listInstalledPlugins().length;

  const sessionStore = new SessionStore(sessionsDir);
  const sessionsCount = sessionStore.list().length;

  const checkpointDir = join(homedir(), ".helm", "checkpoints");
  let checkpointCount = 0;
  if (existsSync(checkpointDir)) {
    try {
      checkpointCount = readdirSync(checkpointDir).length;
    } catch {
      checkpointCount = 0;
    }
  }

  const colorLevel = process.env.NO_COLOR
    ? "none"
    : process.env.FORCE_COLOR
      ? `force(${process.env.FORCE_COLOR})`
      : process.stdout.isTTY
        ? "tty"
        : "none";

  const report = {
    version: getHelmVersion(),
    node: { version: nodeVersion, ok: nodeMajor >= 20 },
    git: { available: gitAvailable, version: gitVersion },
    workspace: { path: resolvedWs, exists: existsSync(resolvedWs) },
    settings: { path: settingsPath ?? null },
    providers,
    hooks: { path: hooksPath, rules: hooksCount },
    memory: memorySummary,
    plugins: { count: pluginsCount },
    sessions: { dir: sessionStore.dir, count: sessionsCount },
    checkpoints: { dir: checkpointDir, entries: checkpointCount },
    terminal: {
      isTTY: Boolean(process.stdout.isTTY),
      columns: process.stdout.columns ?? null,
      rows: process.stdout.rows ?? null,
      colorLevel,
    },
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`Helm Doctor v${report.version}`);
  console.log(`  ${report.node.ok ? "✓" : "!"} Node.js:     ${report.node.version}`);
  console.log(`  ${report.git.available ? "✓" : "!"} Git:         ${report.git.version ?? "not found"}`);
  console.log(`  ${report.workspace.exists ? "✓" : "!"} Workspace:   ${report.workspace.path}`);
  console.log(`  ${report.settings.path ? "✓" : "○"} Settings:    ${report.settings.path ?? "(none)"}`);
  console.log("  Providers:");
  console.log(`    ${providers.deepseek.configured ? "✓" : "○"} deepseek   (${providers.deepseek.env}: ${providers.deepseek.configured ? "set" : "unset"})`);
  console.log(`    ${providers.openai.configured ? "✓" : "○"} openai     (${providers.openai.env}: ${providers.openai.configured ? "set" : "unset"})`);
  console.log(`    ${providers.openrouter.configured ? "✓" : "○"} openrouter (${providers.openrouter.env}: ${providers.openrouter.configured ? "set" : "unset"})`);
  console.log(`    ${providers.groq.configured ? "✓" : "○"} groq       (${providers.groq.env}: ${providers.groq.configured ? "set" : "unset"})`);
  console.log(
    `    ${providers.cloudbase.configured ? "✓" : "○"} cloudbase  (CLOUDBASE_API_KEY: ${providers.cloudbase.hasApiKey ? "set" : "unset"}, CLOUDBASE_BASE_URL/CLOUDBASE_ENV_ID: ${providers.cloudbase.hasBaseUrl ? "set" : "unset"})`,
  );
  console.log(
    `    ${providers.custom.configured ? "✓" : "○"} custom     (HELM_BASE_URL: ${providers.custom.hasBaseUrl ? "set" : "unset"}, HELM_API_KEY: ${providers.custom.hasApiKey ? "set" : "unset"})`,
  );
  console.log(`    ○ ollama     (${providers.ollama.note})`);
  console.log(`  ${report.hooks.path ? "✓" : "○"} Hooks:       ${report.hooks.path ? `${report.hooks.rules} rule(s) (${report.hooks.path})` : "(none)"}`);
  const memTotal = memorySummary.instructions + memorySummary.auto + memorySummary.rules;
  console.log(`  ${memTotal > 0 ? "✓" : "○"} Memory:      ${memTotal} entry/ies`);
  console.log(`  ${pluginsCount > 0 ? "✓" : "○"} Plugins:     ${pluginsCount} installed`);
  console.log(`  ○ Sessions:    ${sessionsCount} saved (${sessionStore.dir})`);
  console.log(`  ○ Checkpoints: ${checkpointCount} entry/ies (${checkpointDir})`);
  console.log(`  ○ Terminal:    TTY=${report.terminal.isTTY} color=${colorLevel}`);
}

function runInitCommand(args: string[]): void {
  let force = false;
  let workspaceRoot = process.cwd();
  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: helm init [--force] [--workspace=<dir>]");
      return;
    } else if (arg === "--force") {
      force = true;
    } else if (arg.startsWith("--workspace=")) {
      workspaceRoot = resolve(arg.slice("--workspace=".length));
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag for init: ${arg}`);
      process.exit(1);
    }
  }
  const res = scaffoldWorkspace(workspaceRoot, force);
  if (res.created.length > 0) {
    console.log("Created:");
    for (const p of res.created) console.log(`  + ${p}`);
  }
  if (res.skipped.length > 0) {
    console.log("Skipped (already exists; pass --force to overwrite):");
    for (const p of res.skipped) console.log(`  = ${p}`);
  }
}

async function main() {
  const rawArgs = process.argv.slice(2);

  // Top-level help / version
  if (rawArgs[0] === "--help" || rawArgs[0] === "-h" || rawArgs[0] === "help") {
    printHelp();
    return;
  }
  if (rawArgs[0] === "--version" || rawArgs[0] === "-v" || rawArgs[0] === "version") {
    console.log(getHelmVersion());
    return;
  }

  // `helm plugin <add|list|remove>` → plugin manager
  if (rawArgs[0] === "plugin") {
    const { installPlugin, uninstallPlugin, listInstalledPlugins } = await import("@helm/plugin");
    const subcommand = rawArgs[1];
    if (subcommand === "add" && rawArgs[2]) {
      const npmPackage = rawArgs[2];
      console.log(`Installing plugin from npm: ${npmPackage}...`);
      try {
        const result = await installPlugin(npmPackage);
        console.log(`Plugin "${result.name}" v${result.version} installed to ${result.path}`);
      } catch (err) {
        console.error(`Failed to install plugin: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
    } else if (subcommand === "list") {
      const plugins = listInstalledPlugins();
      if (plugins.length === 0) {
        console.log("No plugins installed.");
      } else {
        console.log(`Installed plugins (${plugins.length}):`);
        for (const p of plugins) {
          const desc = p.description ? ` — ${p.description}` : "";
          console.log(`  • ${p.name} v${p.version}${desc} (${p.path})`);
        }
      }
    } else if (subcommand === "remove" && rawArgs[2]) {
      const target = rawArgs[2];
      try {
        const removed = await uninstallPlugin(target);
        if (!removed) {
          console.error(`Plugin "${target}" not found.`);
          process.exit(1);
        }
        console.log(`Plugin "${target}" removed.`);
      } catch (err) {
        console.error(`Failed to remove plugin: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
    } else {
      console.error("Usage: helm plugin <add <npm-package> | list | remove <name>>");
      process.exit(1);
    }
    return;
  }

  // `helm replay <journal.jsonl> [--stats] [--timeline] [--json] [--filter=<type>] [--run-id=<id>]`
  if (rawArgs[0] === "replay") {
    const args = rawArgs.slice(1);
    let journalFile: string | undefined;
    let showStats = false;
    let showTimeline = false;
    let asJson = false;
    let filterType: string | undefined;
    let filterRunId: string | undefined;
    for (const arg of args) {
      if (arg === "--help" || arg === "-h") {
        console.log(
          "Usage: helm replay <journal.jsonl> [--stats] [--timeline] [--json] [--filter=<type>] [--run-id=<id>]",
        );
        return;
      } else if (arg === "--stats") {
        showStats = true;
      } else if (arg === "--timeline") {
        showTimeline = true;
      } else if (arg === "--json") {
        asJson = true;
      } else if (arg.startsWith("--filter=")) {
        filterType = arg.slice("--filter=".length);
      } else if (arg.startsWith("--run-id=")) {
        filterRunId = arg.slice("--run-id=".length);
      } else if (arg.startsWith("-")) {
        console.error(`Unknown flag for replay: ${arg}`);
        process.exit(1);
      } else if (!journalFile) {
        journalFile = arg;
      } else {
        console.error(`Unexpected argument for replay: ${arg}`);
        process.exit(1);
      }
    }
    if (!journalFile) {
      console.error(
        "Usage: helm replay <journal.jsonl> [--stats] [--timeline] [--json] [--filter=<type>] [--run-id=<id>]",
      );
      process.exit(1);
    }
    const { readJournal, computeStats, filterEvents, formatTimeline } = await import("@helm/replay");
    const { events, warnings } = readJournal(resolve(journalFile));
    const filtered = filterEvents(events, {
      types: filterType ? filterType.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      runId: filterRunId,
    });
    const stats = computeStats(filtered);
    if (asJson) {
      const jsonOut = showTimeline
        ? { timeline: formatTimeline(filtered), stats, warnings }
        : showStats
          ? { stats, warnings }
          : { events: filtered, stats, warnings };
      console.log(JSON.stringify(jsonOut, null, 2));
      return;
    }
    for (const w of warnings) {
      console.error(`[warn] line ${w.line}: ${w.message}`);
    }
    if (showTimeline) {
      console.log(formatTimeline(filtered));
      return;
    }
    if (showStats) {
      console.log(`Events:   ${filtered.length}`);
      console.log(`Turns:    ${stats.turnCount}`);
      console.log(`Errors:   ${stats.errorCount}`);
      console.log(`Retries:  ${stats.retryAttemptCount}${stats.retryExhausted ? " (exhausted)" : ""}`);
      if (stats.durationMs !== null) console.log(`Duration: ${stats.durationMs}ms`);
      if (stats.exitCode !== null) console.log(`ExitCode: ${stats.exitCode}`);
      if (stats.cancelled) console.log(`Cancelled: ${stats.cancelledReason ?? "yes"}`);
      if (stats.subagentCount) console.log(`Subagents: ${stats.subagentCount}`);
      if (stats.totalInputTokens !== undefined || stats.totalOutputTokens !== undefined) {
        const tokenParts = [`in=${stats.totalInputTokens ?? 0}`];
        if (stats.totalCachedTokens !== undefined && stats.totalCachedTokens > 0) {
          tokenParts.push(`cached=${stats.totalCachedTokens}`);
        }
        tokenParts.push(`out=${stats.totalOutputTokens ?? 0}`);
        if (stats.totalReasoningTokens !== undefined && stats.totalReasoningTokens > 0) {
          tokenParts.push(`reason=${stats.totalReasoningTokens}`);
        }
        if (stats.totalCostUsd !== undefined) {
          tokenParts.push(`cost=$${stats.totalCostUsd.toFixed(6)}`);
        }
        console.log(`Tokens:   ${tokenParts.join(" ")}`);
      }
      const toolEntries = Object.entries(stats.toolCallCounts);
      if (toolEntries.length > 0) {
        console.log("Tools:    " + toolEntries.map(([name, count]) => `${name}=${count}`).join(", "));
      }
      return;
    }
    for (const ev of filtered) {
      const ts = new Date(ev.timestamp).toISOString().slice(11, 23);
      console.log(`[${ts}] ${ev.type} ${JSON.stringify(ev)}`);
    }
    console.log(`\n${filtered.length} event(s) replayed.`);
    return;
  }

  // `helm eval <suite.json> [--json] [--concurrency=<n>]`
  if (rawArgs[0] === "eval") {
    const args = rawArgs.slice(1);
    let suiteFile: string | undefined;
    let asJson = false;
    let concurrency: number | undefined;
    for (const arg of args) {
      if (arg === "--help" || arg === "-h") {
        console.log("Usage: helm eval <suite.json> [--json] [--concurrency=<n>]");
        return;
      } else if (arg === "--json") {
        asJson = true;
      } else if (arg.startsWith("--concurrency=")) {
        const v = Number(arg.slice("--concurrency=".length));
        if (!Number.isInteger(v) || v < 1) {
          console.error(`Invalid --concurrency: ${arg}. Must be an integer >= 1.`);
          process.exit(1);
        }
        concurrency = v;
      } else if (arg.startsWith("-")) {
        console.error(`Unknown flag for eval: ${arg}`);
        process.exit(1);
      } else if (!suiteFile) {
        suiteFile = arg;
      } else {
        console.error(`Unexpected argument for eval: ${arg}`);
        process.exit(1);
      }
    }
    if (!suiteFile) {
      console.error("Usage: helm eval <suite.json> [--json] [--concurrency=<n>]");
      process.exit(1);
    }
    const rawSuite = loadJson<unknown>(suiteFile);
    const cases = Array.isArray(rawSuite)
      ? (rawSuite as EvalCase[])
      : isPlainObject(rawSuite) && Array.isArray(rawSuite.cases)
        ? (rawSuite.cases as EvalCase[])
        : null;
    if (!cases) {
      console.error("Invalid eval suite: expected an array of cases or { cases: [...] }.");
      process.exit(1);
    }
    const { EvalRunner } = await import("@helm/eval");
    const runner = new EvalRunner();
    const result = await runner.runSuite(cases, concurrency ? { concurrency } : undefined);
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(result.summary);
    }
    if (result.failedCases > 0) {
      process.exit(1);
    }
    return;
  }

  // `helm sessions ...`
  if (rawArgs[0] === "sessions") {
    runSessionsCommand(rawArgs.slice(1));
    return;
  }

  // `helm doctor ...`
  if (rawArgs[0] === "doctor") {
    await runDoctorCommand(rawArgs.slice(1));
    return;
  }

  // `helm init ...`
  if (rawArgs[0] === "init") {
    runInitCommand(rawArgs.slice(1));
    return;
  }

  // `helm ask ...` / `helm -p ...` / `helm --print ...` → headless one-shot mode
  const hasPrintFlag = rawArgs.some(
    (a) => a === "-p" || a === "--print" || a.startsWith("--print=") || a.startsWith("-p="),
  );
  if (rawArgs[0] === "ask" || hasPrintFlag) {
    const { settings } = loadSettings(extractWorkspaceArg(rawArgs));
    await runAskMode(rawArgs, settings);
    return;
  }

  // Dispatch:
  //   `helm` / `helm repl` / `helm -c` / `helm --flags` → REPL
  //   `helm run ...` / `helm tools.json ...` → batch
  const isRepl =
    rawArgs.length === 0 ||
    rawArgs[0] === "repl" ||
    rawArgs[0] === "-c" ||
    rawArgs[0]?.startsWith("--");

  if (isRepl) {
    const replArgs = rawArgs[0] === "repl" ? rawArgs.slice(1) : rawArgs;
    const { settings: config, path: configPath } = loadSettings(extractWorkspaceArg(replArgs));
    const parsed = parseReplArgs(replArgs, config);
    const { startRepl } = await import("../src/repl.js");

    // Create streaming bus (shared between provider and REPL)
    const streamingBus = new StreamingBus();

    const built = await buildProvider({
      providerKind: parsed.providerKind,
      model: parsed.model,
      apiKey: parsed.apiKey,
      baseUrl: parsed.baseUrl,
      maxTokens: parsed.maxTokens,
      fallbackProvider: parsed.fallbackProvider,
      fallbackModel: parsed.fallbackModel,
      streamingBus,
      allowModuleFallback: true,
    });

    const effectiveTokenBudgetMax =
      parsed.tokenBudgetMax ?? built.contextWindowHint;

    return startRepl({
      provider: built.provider,
      providerName: built.providerName,
      providerKind: parsed.providerKind,
      model: built.model,
      rawModel: built.rawModel,
      contextWindowHint: built.contextWindowHint,
      baseUrl: built.baseUrl,
      maxTokens: built.maxTokens,
      getMaxTokens: built.getMaxTokens,
      onSetMaxTokens: built.onSetMaxTokens,
      onSwitchModel: built.onSwitchModel,
      budgetMode: parsed.budgetMode,
      showThinking: parsed.showThinking,
      configPath,
      toolsPath: parsed.toolsPath,
      permsPath: parsed.permsPath,
      workspaceRoot: parsed.workspaceRoot,
      sessionsDir: parsed.sessionsDir,
      continueSession: parsed.continueSession,
      resumeSessionId: parsed.resumeSessionId,
      nonInteractive: parsed.nonInteractive,
      riskThreshold: parsed.riskThreshold,
      compaction: parsed.compaction,
      compactionKeepTurns: parsed.compactionKeepTurns,
      tokenBudgetMax: effectiveTokenBudgetMax,
      maxTurns: parsed.maxTurns,
      subagent: parsed.subagent,
      subagentMaxDepth: parsed.subagentMaxDepth,
      noBash: parsed.noBash,
      noGit: parsed.noGit,
      noWebFetch: parsed.noWebFetch,
      noParallelTools: parsed.noParallelTools,
      retries: parsed.retries,
      themePreset: parsed.themePreset,
      systemPrompt: parsed.systemPrompt,
      promptFile: parsed.promptFile,
      promptVars: parsed.promptVars,
      outputStyle: parsed.outputStyle,
      appendPrompt: parsed.appendPrompt,
      noHooks: parsed.noHooks,
      disableHook: parsed.disableHook,
      bypassHookTrust: parsed.bypassHookTrust,
      noTelemetry: parsed.noTelemetry,
      telemetryVerbose: parsed.telemetryVerbose,
      budgetSession: parsed.budgetSession,
      budgetDaily: parsed.budgetDaily,
      budgetMonthly: parsed.budgetMonthly,
      budgetWarning: parsed.budgetWarning,
      noBudget: parsed.noBudget,
      noMemory: parsed.noMemory,
      noAutoMemory: parsed.noAutoMemory,
      noCheckpoint: parsed.noCheckpoint,
      checkpointRetention: parsed.checkpointRetention,
      checkpointDir: parsed.checkpointDir,
      gitCheckpoint: parsed.gitCheckpoint,
      mcpServers: parsed.mcpServers,
      streamingBus,
    });
  }

  // `helm run ...` → batch mode
  if (rawArgs[0] === "run") {
    rawArgs.shift(); // consume "run" subcommand
  }

  const positional: string[] = [];
  let timeoutMs: number | undefined;
  let turnDelayMs = 0;
  let nonInteractive: NonInteractiveStrategy | undefined;
  let riskThreshold: RiskLevel | undefined;
  let subagentEnabled = false;
  let subagentMaxDepth = 3;
  let subagentScriptPath: string | undefined;
  let compactionStrategy: CompactionStrategy | undefined;
  let compactionKeepTurns = 2;
  let tokenBudgetMax: number | undefined;

  const VALID_COMPACTION_STRATEGIES: CompactionStrategy[] = [
    "summarize",
    "truncate",
  ];

  for (const arg of rawArgs) {
    if (arg === "--help" || arg === "-h") {
      printHelp();
      return;
    } else if (arg.startsWith("--non-interactive=")) {
      const strategy = arg.slice("--non-interactive=".length);
      if (!isNonInteractiveStrategy(strategy)) {
        console.error(
          `Invalid --non-interactive value: "${strategy}". Must be one of: ${VALID_STRATEGIES.join(", ")}`,
        );
        process.exit(1);
      }
      nonInteractive = strategy;
    } else if (arg.startsWith("--risk-threshold=")) {
      const level = arg.slice("--risk-threshold=".length);
      const parsedRisk = parseRiskLevelName(level);
      if (parsedRisk === null) {
        console.error(
          `Invalid --risk-threshold value: "${level}". Must be one of: LOW, MEDIUM, HIGH, CRITICAL`,
        );
        process.exit(1);
      }
      riskThreshold = parsedRisk;
    } else if (arg.startsWith("--compaction=")) {
      const s = arg.slice("--compaction=".length);
      if (!(VALID_COMPACTION_STRATEGIES as string[]).includes(s)) {
        console.error(
          `Invalid --compaction value: "${s}". Must be one of: ${VALID_COMPACTION_STRATEGIES.join(", ")}`,
        );
        process.exit(1);
      }
      compactionStrategy = s as CompactionStrategy;
    } else if (arg.startsWith("--compaction-keep-turns=")) {
      const v = Number(arg.slice("--compaction-keep-turns=".length));
      if (!Number.isInteger(v) || v < 1) {
        console.error(
          `Invalid --compaction-keep-turns value: ${arg}. Must be an integer >= 1.`,
        );
        process.exit(1);
      }
      compactionKeepTurns = v;
    } else if (arg.startsWith("--token-budget=")) {
      const v = Number(arg.slice("--token-budget=".length));
      if (!Number.isFinite(v) || v <= 0) {
        console.error(`Invalid --token-budget value: ${arg}`);
        process.exit(1);
      }
      tokenBudgetMax = v;
    } else if (arg === "--subagent") {
      subagentEnabled = true;
    } else if (arg.startsWith("--subagent-script=")) {
      subagentScriptPath = arg.slice("--subagent-script=".length);
    } else if (arg.startsWith("--subagent-max-depth=")) {
      const v = Number(arg.slice("--subagent-max-depth=".length));
      if (!Number.isInteger(v) || v < 1) {
        console.error(
          `Invalid --subagent-max-depth value: ${arg}. Must be an integer >= 1.`,
        );
        process.exit(1);
      }
      subagentMaxDepth = v;
    } else if (arg.startsWith("--timeout=")) {
      const v = Number(arg.slice("--timeout=".length));
      if (!Number.isFinite(v) || v <= 0) {
        console.error(`Invalid --timeout value: ${arg}`);
        process.exit(1);
      }
      timeoutMs = v;
    } else if (arg === "--timeout") {
      console.error("--timeout requires a value, e.g. --timeout=5000");
      process.exit(1);
    } else if (arg.startsWith("--turn-delay-ms=")) {
      const v = Number(arg.slice("--turn-delay-ms=".length));
      if (!Number.isFinite(v) || v < 0) {
        console.error(`Invalid --turn-delay-ms value: ${arg}`);
        process.exit(1);
      }
      turnDelayMs = v;
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag: ${arg}. Run "helm --help" for usage.`);
      process.exit(1);
    } else {
      positional.push(arg);
    }
  }

  // Validate risk-threshold strategy requires threshold
  if (nonInteractive === "risk-threshold" && riskThreshold === undefined) {
    console.error(
      "--non-interactive=risk-threshold requires --risk-threshold=<LOW|MEDIUM|HIGH|CRITICAL>",
    );
    process.exit(1);
  }

  if (positional.length < 3) {
    console.error(
      "Usage: helm run <tools.json> <script.jsonl> <perms.json> [runId] [flags]",
    );
    console.error("Run \"helm --help\" for available flags.");
    process.exit(1);
  }

  const [toolsPath, scriptPath, permsPath] = positional;
  const runId = positional[3] ?? `run-${Date.now()}`;

  // 1. Load permissions
  const permRules = loadJson<PermRule[]>(permsPath);
  const permissionRuntime = new PermissionRuntime();
  for (const rule of permRules) {
    const parsedRisk = parseRiskLevelName(rule.riskLevel);
    if (parsedRisk === null) {
      throw new Error(`Invalid permission rule riskLevel "${rule.riskLevel}" for pattern "${rule.pattern}"`);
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

  // 2. Build permission policy (if non-interactive)
  let permissionPolicy: PermissionPolicy | undefined;
  if (nonInteractive) {
    permissionPolicy = {
      strategy: nonInteractive,
      riskThreshold,
    };
  }

  // 3. Load tools and register
  const toolDefs = loadJson<ToolDef[]>(toolsPath);
  const toolRuntime = new ToolRuntime(permissionRuntime, permissionPolicy);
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
      async execute(args: Record<string, unknown>) {
        // Simple echo for CLI demo — in production this is the real tool impl
        return JSON.stringify(Object.entries(args).map(([k, v]) => `${k}=${v}`));
      },
    });
  }

  // 4. Load script
  const resolvedScript = resolve(scriptPath);
  if (!existsSync(resolvedScript)) {
    throw new Error(`File not found: ${resolvedScript}`);
  }
  const rawScript = readFileSync(resolvedScript, "utf-8").trim();
  if (!rawScript) {
    throw new Error(`Script file is empty: ${resolvedScript}`);
  }
  const scriptLines: ScriptLine[] = rawScript
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as ScriptLine);
  const messages: Message[] = scriptLines.map(
    (s) => ({ role: s.role, content: s.content, toolCalls: s.toolCalls }) as Message,
  );

  const baseProvider = new ScriptedProvider(messages);
  const provider = turnDelayMs > 0
    ? {
        async send(msgs: Message[], signal?: AbortSignal): Promise<Message> {
          await new Promise<void>((resolveDelay, reject) => {
            const t = setTimeout(resolveDelay, turnDelayMs);
            const onAbort = () => {
              clearTimeout(t);
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            };
            if (signal?.aborted) {
              onAbort();
              return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
          });
          return baseProvider.send(msgs, signal);
        },
      }
    : baseProvider;

  // 5. Create journal
  const journalPath = join(tmpdir(), `helm-${runId}.jsonl`);
  const journal = new JsonlJournal(journalPath);
  await journal.open();

  // Intercept append to print in real time
  const originalAppend = journal.append.bind(journal) as (
    event: Record<string, unknown>,
  ) => Promise<void>;
  journal.append = async (event) => {
    const ts = formatTime();
    switch (event.type) {
      case "run:start":
        console.log(`🚀 [${ts}] RUN START    id=${event.runId}`);
        break;
      case "turn:start":
        console.log(`🔄 [${ts}] TURN ${event.turnIndex} START`);
        break;
      case "tool:call":
        console.log(
          `🔧 [${ts}] TOOL CALL    ${event.toolName}(${JSON.stringify(event.args)})`,
        );
        break;
      case "tool:result": {
        const out = String(event.output ?? "");
        const icon = out.startsWith("Error: permission denied") ? "⛔" : "📤";
        console.log(
          `${icon} [${ts}] TOOL RESULT  ${out.length > 80 ? out.slice(0, 80) + "..." : out}`,
        );
        break;
      }
      case "permission:allowed":
        console.log(`✅ [${ts}] PERM ALLOW   ${event.toolName}`);
        break;
      case "permission:denied":
        console.log(
          `⛔ [${ts}] PERM DENY    ${event.toolName} — ${event.reason}`,
        );
        break;
      case "error":
        console.log(`❌ [${ts}] ERROR        ${event.message}`);
        break;
      case "run:cancelled":
        console.log(`🛑 [${ts}] CANCELLED    reason=${event.reason}`);
        break;
      case "compaction":
        console.log(
          `🗜️  [${ts}] COMPACTION    strategy=${event.strategy} msgs ${event.messageCountBefore}→${event.messageCountAfter} tokens ${event.tokensEstimatedBefore}→${event.tokensEstimatedAfter}`,
        );
        break;
      case "subagent:spawn":
        console.log(
          `🤖 [${ts}] SUBAGENT SPAWN  parent=${event.runId} child=${event.childRunId}`,
        );
        break;
      case "subagent:complete":
        console.log(
          `🏁 [${ts}] SUBAGENT DONE   child=${event.runId} parent=${event.parentRunId} exitCode=${event.exitCode}`,
        );
        break;
      case "run:end":
        console.log(`✅ [${ts}] RUN END      exitCode=${event.exitCode}`);
        break;
    }
    await originalAppend(event);
  };

  // 6. Run!
  const modeLabel = [
    nonInteractive
      ? `non-interactive (${nonInteractive}${riskThreshold ? `, threshold=${riskThreshold}` : ""})`
      : "interactive",
    compactionStrategy
      ? `compaction=${compactionStrategy}, keep=${compactionKeepTurns}, budget=${tokenBudgetMax ?? 4096}`
      : null,
    subagentEnabled
      ? `subagent, maxDepth=${subagentMaxDepth}`
      : null,
  ]
    .filter(Boolean)
    .join(", ");
  console.log(`\n${"=".repeat(50)}`);
  console.log(`Helm CLI — runId: ${runId}`);
  console.log(
    `Tools: ${toolRuntime.getToolNames().length}, Script: ${scriptLines.length}, Perms: ${permRules.length}` +
      (timeoutMs !== undefined ? `, Timeout: ${timeoutMs}ms` : "") +
      `, Mode: ${modeLabel}`,
  );
  console.log(`Journal: ${journalPath}`);
  console.log(`${"=".repeat(50)}\n`);

  // 7. Signal setup (before subagent/AgentLoop — both need it)
  const sigintController = new AbortController();
  const onSigint = () => {
    console.log("\n^C received — cancelling run...");
    sigintController.abort();
  };
  process.on("SIGINT", onSigint);

  let result: Awaited<ReturnType<AgentLoop["run"]>>;
  try {
    let tokenBudget: TokenBudget | undefined;
    let compaction: Compaction | undefined;
    let contextBuilder: ContextBuilder | undefined;

    if (compactionStrategy) {
      const tokenCounter = new CharTokenCounter();
      contextBuilder = new ContextBuilder(tokenCounter);
      const budgetMax = tokenBudgetMax ?? 4096;

      tokenBudget = new TokenBudget(budgetMax);

      // When summarizing, give compaction its own ScriptedProvider so it
      // doesn't consume responses meant for the main agent loop.
      const compactionProvider =
        compactionStrategy === "summarize"
          ? new ScriptedProvider([
              {
                role: "assistant" as const,
                content:
                  "[Compaction summary] Previous conversation covered tool calls and their results. The agent completed several tasks successfully.",
              },
            ])
          : undefined;

      compaction = new Compaction({
        strategy: compactionStrategy,
        provider: compactionProvider,
        tokenCounter,
        keepRecentTurns: compactionKeepTurns,
      });
    }

    // 8. Wire up subagent support (if --subagent flag)
    if (subagentEnabled) {
      // Subagent gets its own ScriptedProvider so it doesn't
      // consume responses meant for the parent agent.
      let subagentProvider = new ScriptedProvider([]);
      if (subagentScriptPath) {
        const resolvedChild = resolve(subagentScriptPath);
        if (!existsSync(resolvedChild)) {
          throw new Error(`File not found: ${resolvedChild}`);
        }
        const rawChildScript = readFileSync(resolvedChild, "utf-8").trim();
        if (!rawChildScript) {
          throw new Error(`Subagent script file is empty: ${resolvedChild}`);
        }
        const childScriptLines: ScriptLine[] = rawChildScript
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0)
          .map((l) => JSON.parse(l) as ScriptLine);
        const childMessages: Message[] = childScriptLines.map(
          (s) =>
            ({
              role: s.role,
              content: s.content,
              toolCalls: s.toolCalls,
            }) as Message,
        );
        subagentProvider = new ScriptedProvider(childMessages);
      }

      const subagentRuntime = new SubagentRuntime({
        provider: subagentProvider,
        journalPath,
        toolRuntime,
        permissionRuntime,
        permissionPolicy,
        maxDepth: subagentMaxDepth,
        signal: sigintController.signal,
      });

      toolRuntime.register(createSubagentTool(subagentRuntime, runId, 0));
    }

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 10,
      signal: sigintController.signal,
      maxDurationMs: timeoutMs,
      tokenBudget,
      contextBuilder,
      compaction,
    });
    result = await loop.run(runId, "User request (script-driven)");
  } finally {
    process.off("SIGINT", onSigint);
    await journal.close();
  }

  console.log(`\nDone. Journal → ${journalPath}`);

  // Determine exit code
  if (result.exitCode !== 0) {
    process.exit(result.exitCode);
  }
  if (result.permissionDenied) {
    process.exit(EXIT_PERMISSION_DENIED);
  }
}

main().catch((err) => {
  console.error("FATAL:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
