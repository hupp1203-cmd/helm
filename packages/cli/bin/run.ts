#!/usr/bin/env node
import { readFileSync, existsSync } from "node:fs";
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
  AgentLoop,
  ToolRuntime,
  PermissionRuntime,
  Compaction,
  CharTokenCounter,
  ContextBuilder,
  SubagentRuntime,
  createSubagentTool,
} from "@helm/runtime";
import type { CompactionStrategy } from "@helm/runtime";
import type { EvalCase } from "@helm/eval";
import { VALID_THEME_PRESETS, type ThemePreset } from "../src/theme.js";
import type { McpServerFlag } from "../src/repl.js";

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
  helm run <tools.json> <script.jsonl> <perms.json> [runId] [flags]
  helm plugin <add <pkg> | list | remove <name>>        Manage installed plugins
  helm replay <journal.jsonl> [--stats] [--json] [--filter=<type>]
  helm eval <suite.json> [--json]                       Run an evaluation suite

Global flags:
  -h, --help                                            Show this help message
  -v, --version                                         Show version number

REPL flags:
  --provider=<scripted|deepseek>                        Provider backend (default: scripted)
  --model=<name>                                        Model identifier
  --api-key=<key>                                       API key (or DEEPSEEK_API_KEY)
  --base-url=<url>                                      Custom OpenAI-compatible base URL
  --tools=<tools.json>                                  Custom tool definitions file
  --perms=<perms.json>                                  Permission rules file
  --workspace=<dir>                                     Workspace root directory
  --non-interactive=<auto-approve|auto-deny|risk-threshold>
  --risk-threshold=<LOW|MEDIUM|HIGH|CRITICAL>
  --compaction=<summarize|truncate>
  --compaction-keep-turns=<n>
  --token-budget=<n>
  --max-turns=<n>
  --subagent                                            Enable spawn_subagent tool
  --subagent-max-depth=<n>                              Max subagent nesting depth
  --no-bash                                             Disable built-in bash tool
  --theme=<dark|light|high-contrast|no-color>           UI color theme
  --system-prompt=<text>                                Override system prompt
  --no-system-prompt                                    Disable system prompt
  --prompt-file=<path>                                  Load prompt template from file
  --prompt-var=<key=value>                              Inject prompt template variable
  --output-style=<name>                                 Apply prompt output style
  --append-prompt=<text>                                Append text to system prompt
  --mcp-server=<name>=<command>                         Connect stdio MCP server
  --mcp-config=<mcp.json>                               Load stdio/HTTP MCP servers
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

const EXIT_PERMISSION_DENIED = 2;

// ── Config file: ~/.helm/settings.json (like ~/.claude/settings.json) ──────

interface HelmSettings {
  provider?: "scripted" | "deepseek";
  model?: string;
  /** API key inline. */
  apiKey?: string;
  baseUrl?: string;
  /** System prompt. null = no system message. Omit = auto-derived. */
  systemPrompt?: string | null;
  tools?: string;
  perms?: string;
  workspace?: string;
  nonInteractive?: "auto-approve" | "auto-deny" | "risk-threshold";
  riskThreshold?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  compaction?: "summarize" | "truncate";
  compactionKeepTurns?: number;
  tokenBudget?: number;
  maxTurns?: number;
  theme?: ThemePreset;
  noBash?: boolean;
  subagent?: boolean;
  subagentMaxDepth?: number;
}

function loadSettings(): { settings: HelmSettings; path?: string } {
  const home = homedir();
  const candidates = [
    resolve(process.cwd(), ".helm", "settings.json"),
    resolve(home, ".helm", "settings.json"),
    // Backward-compat
    resolve(process.cwd(), ".helmrc.json"),
    resolve(home, ".helmrc.json"),
  ];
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

// ── REPL argument parsing ─────────────────────────────────────────────────

function parseReplArgs(
  args: string[],
  base: HelmSettings = {},
): {
  providerKind: "scripted" | "deepseek";
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  toolsPath?: string;
  permsPath?: string;
  workspaceRoot?: string;
  nonInteractive?: NonInteractiveStrategy;
  riskThreshold?: RiskLevel;
  compaction?: CompactionStrategy;
  compactionKeepTurns: number;
  tokenBudgetMax?: number;
  maxTurns: number;
  subagent: boolean;
  subagentMaxDepth: number;
  noBash: boolean;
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
  let providerKind: "scripted" | "deepseek" = base.provider ?? "scripted";
  let model: string | undefined = base.model;
  let apiKey: string | undefined = base.apiKey;
  let baseUrl: string | undefined = base.baseUrl;
  let systemPrompt: string | null | undefined = base.systemPrompt;
  let toolsPath: string | undefined = base.tools;
  let permsPath: string | undefined = base.perms;
  let workspaceRoot: string | undefined = base.workspace;
  let nonInteractive: NonInteractiveStrategy | undefined;
  let riskThreshold: RiskLevel | undefined;
  let compaction: CompactionStrategy | undefined = base.compaction;
  let compactionKeepTurns = base.compactionKeepTurns ?? 2;
  let tokenBudgetMax: number | undefined = base.tokenBudget;
  let maxTurns = base.maxTurns ?? 20;
  let subagent = base.subagent ?? false;
  let subagentMaxDepth = base.subagentMaxDepth ?? 3;
  let noBash = base.noBash ?? false;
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
      if (p !== "scripted" && p !== "deepseek") {
        console.error(`Invalid --provider: ${p}. Must be scripted or deepseek.`);
        process.exit(1);
      }
      providerKind = p;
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
    } else if (arg.startsWith("--tools=")) {
      toolsPath = arg.slice("--tools=".length);
    } else if (arg.startsWith("--perms=")) {
      permsPath = arg.slice("--perms=".length);
    } else if (arg.startsWith("--workspace=")) {
      workspaceRoot = arg.slice("--workspace=".length);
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
    } else if (arg.startsWith("--max-turns=")) {
      const v = Number(arg.slice("--max-turns=".length));
      if (!Number.isInteger(v) || v < 1) {
        console.error(`Invalid --max-turns: ${arg}. Must be an integer >= 1.`);
        process.exit(1);
      }
      maxTurns = v;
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
    model,
    apiKey,
    baseUrl,
    toolsPath,
    permsPath,
    workspaceRoot,
    nonInteractive,
    riskThreshold,
    compaction,
    compactionKeepTurns,
    tokenBudgetMax,
    maxTurns,
    subagent,
    subagentMaxDepth,
    noBash,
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

  // Dispatch:
  //   `helm` / `helm repl` / `helm --flags` → REPL
  //   `helm plugin ...` → plugin manager
  //   `helm replay ...` → journal replay & stats
  //   `helm eval ...` → eval suite runner
  //   `helm run ...` / `helm tools.json ...` → batch
  const isRepl =
    rawArgs.length === 0 ||
    rawArgs[0] === "repl" ||
    rawArgs[0]?.startsWith("--");

  if (isRepl) {
    const replArgs = rawArgs[0] === "repl" ? rawArgs.slice(1) : rawArgs;
    const { settings: config, path: configPath } = loadSettings();
    const parsed = parseReplArgs(replArgs, config);
    const { startRepl } = await import("../src/repl.js");

    // Create streaming bus (shared between provider and REPL)
    const streamingBus = new StreamingBus();

    // Build provider
    let replProvider: Provider;
    let providerName: string;
    if (parsed.providerKind === "deepseek") {
      const apiKey = parsed.apiKey ?? process.env.DEEPSEEK_API_KEY;
      if (!apiKey) {
        console.error(
          "DeepSeek provider requires DEEPSEEK_API_KEY env var or --api-key flag.",
        );
        process.exit(1);
      }
      try {
        const mod = await import("@helm/provider-deepseek");
        const OpenAIC = mod.OpenAICompatibleProvider;
        providerName = parsed.model ?? "deepseek-v4-flash";
        replProvider = new OpenAIC({
          apiKey,
          model: providerName,
          ...(parsed.baseUrl ? { baseURL: parsed.baseUrl } : {}),
          streamingBus,
        });
      } catch (err) {
        console.error(
          `Failed to load @helm/provider-deepseek (${err instanceof Error ? err.message : String(err)}). Falling back to ScriptedProvider.`,
        );
        providerName = "scripted (fallback)";
        replProvider = new ScriptedProvider([]);
      }
    } else {
      providerName = "scripted";
      replProvider = new ScriptedProvider([]);
    }

    return startRepl({
      provider: replProvider,
      providerName,
      providerKind: parsed.providerKind,
      model: parsed.model ?? providerName,
      configPath,
      toolsPath: parsed.toolsPath,
      permsPath: parsed.permsPath,
      workspaceRoot: parsed.workspaceRoot,
      nonInteractive: parsed.nonInteractive,
      riskThreshold: parsed.riskThreshold,
      compaction: parsed.compaction,
      compactionKeepTurns: parsed.compactionKeepTurns,
      tokenBudgetMax: parsed.tokenBudgetMax,
      maxTurns: parsed.maxTurns,
      subagent: parsed.subagent,
      subagentMaxDepth: parsed.subagentMaxDepth,
      noBash: parsed.noBash,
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

  // `helm replay <journal.jsonl> [--stats] [--json] [--filter=<type>]`
  if (rawArgs[0] === "replay") {
    const args = rawArgs.slice(1);
    let journalFile: string | undefined;
    let showStats = false;
    let asJson = false;
    let filterType: string | undefined;
    for (const arg of args) {
      if (arg === "--help" || arg === "-h") {
        console.log("Usage: helm replay <journal.jsonl> [--stats] [--json] [--filter=<type>]");
        return;
      } else if (arg === "--stats") {
        showStats = true;
      } else if (arg === "--json") {
        asJson = true;
      } else if (arg.startsWith("--filter=")) {
        filterType = arg.slice("--filter=".length);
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
      console.error("Usage: helm replay <journal.jsonl> [--stats] [--json] [--filter=<type>]");
      process.exit(1);
    }
    const { readJournal, computeStats } = await import("@helm/replay");
    const { events, warnings } = readJournal(resolve(journalFile));
    const filtered = filterType ? events.filter((e) => e.type === filterType) : events;
    const stats = computeStats(filtered);
    if (asJson) {
      console.log(
        JSON.stringify(
          showStats ? { stats, warnings } : { events: filtered, stats, warnings },
          null,
          2,
        ),
      );
      return;
    }
    for (const w of warnings) {
      console.error(`[warn] line ${w.line}: ${w.message}`);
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
        console.log(
          `Tokens:   in=${stats.totalInputTokens ?? 0} out=${stats.totalOutputTokens ?? 0}` +
            (stats.totalCostUsd !== undefined ? ` cost=$${stats.totalCostUsd.toFixed(6)}` : ""),
        );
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

  // `helm eval <suite.json> [--json]`
  if (rawArgs[0] === "eval") {
    const args = rawArgs.slice(1);
    let suiteFile: string | undefined;
    let asJson = false;
    for (const arg of args) {
      if (arg === "--help" || arg === "-h") {
        console.log("Usage: helm eval <suite.json> [--json]");
        return;
      } else if (arg === "--json") {
        asJson = true;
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
      console.error("Usage: helm eval <suite.json> [--json]");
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
    const result = await runner.runSuite(cases);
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
