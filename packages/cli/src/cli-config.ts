import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  RiskLevel,
  type NonInteractiveStrategy,
  type Message,
} from "@helm/core";
import { VALID_THEME_PRESETS, type ThemePreset } from "./theme.js";
import type {
  BudgetMode,
  McpServerFlag,
  ModelInfo,
  PresetProviderKind,
  ReasoningEffort,
  ReplProviderKind,
} from "./repl-types.js";

// ── Constants & guards ─────────────────────────────────────────────────────

export const VALID_PROVIDER_KINDS: readonly ReplProviderKind[] = [
  "scripted",
  "deepseek",
  "openai",
  "openrouter",
  "ollama",
  "groq",
  "gemini",
  "cloudbase",
  "anthropic",
  "cloudbase-anthropic",
  "custom",
];

export const VALID_PRESET_KINDS: readonly PresetProviderKind[] = [
  "deepseek",
  "openai",
  "openrouter",
  "ollama",
  "groq",
  "gemini",
  "cloudbase",
  "anthropic",
  "cloudbase-anthropic",
  "custom",
];

export const VALID_REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "low",
  "medium",
  "high",
];

export const VALID_STRATEGIES: readonly NonInteractiveStrategy[] = [
  "auto-approve",
  "auto-deny",
  "risk-threshold",
];

export const VALID_RISK_LEVELS = new Set<string>(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);

export const READ_ONLY_BUILTINS = new Set<string>([
  "read",
  "ls",
  "glob",
  "grep",
  "git_status",
  "git_diff",
  "git_log",
  "todo_read",
  "todo_write",
  "bash_output",
]);

export const EXIT_PERMISSION_DENIED = 2;
export const EXIT_TIMEOUT = 124;

export function isProviderKind(s: string): s is ReplProviderKind {
  return (VALID_PROVIDER_KINDS as readonly string[]).includes(s);
}

export function isPresetKind(s: string): s is PresetProviderKind {
  return (VALID_PRESET_KINDS as readonly string[]).includes(s);
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function parseRiskLevelName(level: string): RiskLevel | null {
  if (!VALID_RISK_LEVELS.has(level)) return null;
  return RiskLevel[level as keyof typeof RiskLevel];
}

export function isThemePreset(s: string): s is ThemePreset {
  return (VALID_THEME_PRESETS as readonly string[]).includes(s);
}

export function isNonInteractiveStrategy(s: string): s is NonInteractiveStrategy {
  return (VALID_STRATEGIES as readonly string[]).includes(s);
}

export function isBudgetMode(s: string): s is BudgetMode {
  return s === "context-window" || s === "cumulative";
}

export function isReasoningEffort(s: string): s is ReasoningEffort {
  return (VALID_REASONING_EFFORTS as readonly string[]).includes(s);
}

const CONTEXT_WINDOW_SUFFIX_RE = /^(.+?)\s*\[(\d+(?:\.\d+)?)\s*([km])\]$/i;

/** Parse Claude-style context-window annotations like `hy4-flash[1m]` or `claude-sonnet-4[200k]`. */
export function parseModelAnnotation(model: string): ModelInfo {
  const rawModel = model.trim();
  const match = rawModel.match(CONTEXT_WINDOW_SUFFIX_RE);
  if (!match) {
    return { model: rawModel, rawModel };
  }
  const base = match[1]!.trim();
  const qty = Number.parseFloat(match[2]!);
  const unit = match[3]!.toLowerCase();
  const multiplier = unit === "m" ? 1_000_000 : 1_000;
  const hint = Math.round(qty * multiplier);
  if (!base || !Number.isFinite(hint) || hint <= 0) {
    return { model: rawModel, rawModel };
  }
  return { model: base, rawModel, contextWindowHint: hint };
}

// ── File / script / stdin loaders ──────────────────────────────────────────

export interface ScriptLine {
  role: string;
  content: string;
  toolCalls?: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
  }>;
  reasoningContent?: string;
  thinkingSignature?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    cacheCreationTokens?: number;
    reasoningTokens?: number;
  };
  finishReason?: string;
}

export function loadJson<T>(path: string): T {
  const fullPath = resolve(path);
  if (!existsSync(fullPath)) {
    throw new Error(`File not found: ${fullPath}`);
  }
  return JSON.parse(readFileSync(fullPath, "utf-8")) as T;
}

export function loadScriptMessages(scriptPath: string): Message[] {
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
        ...(s.reasoningContent ? { reasoningContent: s.reasoningContent } : {}),
        ...(s.thinkingSignature ? { thinkingSignature: s.thinkingSignature } : {}),
        ...(s.usage ? { usage: s.usage } : {}),
        ...(s.finishReason ? { finishReason: s.finishReason } : {}),
      }) as Message,
  );
}

export async function readStdin(idleTimeoutMs?: number): Promise<string> {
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

export function formatTime(): string {
  return new Date().toISOString().slice(11, 19);
}

export function getHelmVersion(): string {
  for (const rel of ["../../package.json", "../package.json", "../../../package.json"]) {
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

// ── MCP config loader ──────────────────────────────────────────────────────

/** Load --mcp-config JSON file (stdio and HTTP/SSE/Streamable HTTP servers) → McpServerFlag[]. */
export function loadMcpConfig(configPath: string): McpServerFlag[] {
  const cfg = loadJson<unknown>(configPath);
  if (!isPlainObject(cfg) || !isPlainObject(cfg.mcpServers)) {
    throw new Error('Invalid mcp-config: expected top-level plain object "mcpServers"');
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

// ── Settings file: .helm/settings.json / ~/.helm/settings.json ─────────────

export interface HelmSettings {
  provider?: ReplProviderKind;
  fallbackProvider?: PresetProviderKind;
  fallbackModel?: string;
  model?: string;
  /** API key inline. */
  apiKey?: string;
  baseUrl?: string;
  /** Max output tokens per model response. */
  maxTokens?: number;
  /** Reasoning effort level for OpenAI-compatible reasoning models. */
  reasoningEffort?: ReasoningEffort;
  /** Enable/disable streaming (default: true). */
  stream?: boolean;
  /** Per-tool execution timeout in ms. */
  toolTimeoutMs?: number;
  /** Enable Anthropic ephemeral prompt caching (--prompt-cache). */
  promptCaching?: boolean;
  /** Disable live tool output streaming in TTY REPL (--no-tool-stream). */
  noToolStream?: boolean;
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
  subagentTimeoutMs?: number;
  subagentMaxCostUsd?: number;
}

/** Pre-scan CLI args for `--workspace=<dir>` so settings.json loads from the target workspace. */
export function extractWorkspaceArg(args: readonly string[]): string | undefined {
  let ws: string | undefined;
  for (const arg of args) {
    if (arg.startsWith("--workspace=")) {
      const val = arg.slice("--workspace=".length).trim();
      if (val) ws = val;
    }
  }
  return ws;
}

export function loadSettings(workspaceDir?: string): { settings: HelmSettings; path?: string } {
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

// ── Numeric flag parsers ───────────────────────────────────────────────────

export function parseNonNegativeBudget(flagName: string, raw: string): number {
  const trimmed = raw.trim();
  const v = Number(trimmed);
  if (!trimmed || !Number.isFinite(v) || v < 0) {
    console.error(`Invalid ${flagName}: ${raw}. Must be a finite non-negative number.`);
    process.exit(1);
  }
  return v;
}

export function parsePositiveIntFlag(flagName: string, raw: string): number {
  const trimmed = raw.trim();
  const v = Number(trimmed);
  if (!trimmed || !Number.isFinite(v) || !Number.isInteger(v) || v <= 0) {
    console.error(`Invalid ${flagName}: ${raw}. Must be a positive integer.`);
    process.exit(1);
  }
  return v;
}

export function parseNonNegativeIntFlag(flagName: string, raw: string): number {
  const trimmed = raw.trim();
  const v = Number(trimmed);
  if (!trimmed || !Number.isFinite(v) || !Number.isInteger(v) || v < 0) {
    console.error(`Invalid ${flagName}: ${raw}. Must be an integer >= 0.`);
    process.exit(1);
  }
  return v;
}

export function parseNonNegativeNumberFlag(flagName: string, raw: string): number {
  const trimmed = raw.trim();
  const v = Number(trimmed);
  if (!trimmed || !Number.isFinite(v) || v < 0) {
    console.error(`Invalid ${flagName}: ${raw}. Must be a non-negative number.`);
    process.exit(1);
  }
  return v;
}

export function parsePositiveNumberFlag(flagName: string, raw: string): number {
  const trimmed = raw.trim();
  const v = Number(trimmed);
  if (!trimmed || !Number.isFinite(v) || v <= 0) {
    console.error(`Invalid ${flagName}: ${raw}. Must be a positive number.`);
    process.exit(1);
  }
  return v;
}

// ── Help output ────────────────────────────────────────────────────────────

export function printHelp(): void {
  console.log(`Helm CLI v${getHelmVersion()}

Usage:
  helm [repl] [flags]                                   Start interactive REPL (default)
  helm ask "<prompt>" [flags]                           Headless one-shot prompt execution
  helm -p|--print "<prompt>" [flags]                    Alias for helm ask (also reads piped stdin)
  helm sessions [list|show|delete|export|search|prune] [flags]
  helm doctor [--json] [--probe] [--provider=<kind>] [--model=<id>] [--base-url=<url>] [--timeout=<ms>]
  helm init [--force] [--workspace=<dir>]               Scaffold .helm/settings.json and memory template
  helm run <tools.json> <script.jsonl> <perms.json> [runId] [flags]
  helm plugin <add <pkg> | list | remove <name>>        Manage installed plugins
  helm replay <journal.jsonl> [--stats] [--timeline] [--json] [--export=md|html] [--output=<path>] [--filter=<type>] [--filter-tool=<name>] [--errors-only] [--run-id=<id>]
  helm replay compare <baseline.jsonl> <candidate.jsonl> [--json] [--output=<path>]
  helm eval <suite.json> [--json] [--markdown] [--output=<path>] [--concurrency=<n>] [--retries=<n>] [--provider=...]

Global flags:
  -h, --help                                            Show this help message
  -v, --version                                         Show version number

Provider flags (REPL, ask & eval):
  --provider=<scripted|deepseek|openai|openrouter|ollama|groq|gemini|cloudbase|anthropic|cloudbase-anthropic|custom>
  --fallback-provider=<deepseek|openai|openrouter|ollama|groq|gemini|cloudbase|anthropic|cloudbase-anthropic|custom>
  --fallback-model=<name>                               Model override for fallback provider
  --model=<name>                                        Model identifier (supports [1m]/[200k] suffix)
  --api-key=<key>                                       API key (overrides provider env var)
  --base-url=<url>                                      Custom OpenAI/Anthropic-compatible base URL
  --max-tokens=<n>                                      Max output tokens per response (default: 16384)
  --prompt-cache | --no-prompt-cache                    Enable Anthropic ephemeral prompt caching
  --reasoning-effort=<low|medium|high>                  Reasoning effort hint (OpenAI-compatible models)
  --no-stream                                           Disable SSE streaming (use non-streaming completions)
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
  --no-tool-stream                                      Disable live tool stdout/stderr preview in TTY REPL
  --timeout=<ms>                                        Wall-clock timeout (ask/run)
  --tool-timeout=<ms>                                   Default per-tool execution timeout
  --subagent                                            Enable spawn_subagent tool
  --subagent-max-depth=<n>                              Max subagent nesting depth
  --subagent-timeout=<ms>                               Wall-clock timeout cap per spawned subagent
  --subagent-max-cost=<usd>                             Max USD cost cap per spawned subagent
  --no-bash                                             Disable built-in bash tool
  --no-git                                              Disable built-in git tools
  --no-web-fetch                                        Disable built-in web_fetch tool
  --no-parallel-tools                                   Run read-only tools sequentially

Ask output & structured output flags:
  --output-format=<text|json|stream-json>               Output format (default: text)
  --json                                                Alias for --output-format=json
  --response-format=<text|json>                         Request valid JSON object output
  --schema=<schema.json>                                Enforce & validate JSON Schema output (1 auto-retry)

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
  --tool-timeout=<ms>
  --turn-delay-ms=<ms>`);
}
