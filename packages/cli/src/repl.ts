import * as readline from "node:readline";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
  JsonlJournal,
  RiskLevel,
  TokenBudget,
  type PermissionPolicy,
  type NonInteractiveStrategy,
  StreamingBus,
} from "@helm/core";
import type { Provider, Tool, Message } from "@helm/core";
import {
  AgentLoop,
  ToolRuntime,
  PermissionRuntime,
  Compaction,
  CharTokenCounter,
  ContextBuilder,
  SubagentRuntime,
  WorkspaceGuard,
  BashSafety,
  TaskStore,
  DEFAULT_RETRY_POLICY,
  createSubagentTool,
  createBashTool,
  registerFileTools,
  registerBashTool,
  registerGitTools,
  registerTaskTools,
  registerWebFetchTool,
  type CompactionStrategy,
  type MessageRecord,
  type TokenCounter,
} from "@helm/runtime";
import { McpRegistry, type AnyMcpServerConfig } from "@helm/mcp";
import { PluginLoader } from "@helm/plugin";
import { SkillRegistry, createBuiltinSkills, loadUserSkills, parseSkillInput } from "@helm/skill";
import { PromptBuilder } from "@helm/prompt";
import { HookRuntime } from "@helm/hooks";
import type { HookEvent } from "@helm/hooks";
import { TelemetryManager, loadTelemetryConfig } from "@helm/telemetry";
import { UsageTracker } from "@helm/usage";
import {
  MemoryStore,
  detectAutoMemoryTriggers,
  createAutoMemoryWrite,
} from "@helm/memory";
import { CheckpointManager, type FileSnapshot } from "@helm/checkpoint";
import {
  PasteBuffer,
  pastePlaceholder,
  expandPastes,
  BRACKETED_PASTE_ON,
  BRACKETED_PASTE_OFF,
} from "./paste.js";
import {
  theme,
  VALID_THEME_PRESETS,
  getActiveThemeName,
  setActiveTheme,
  type ThemePreset,
} from "./theme.js";
import { InputFrame, displayWidth } from "./input-frame.js";
import { renderStatusBar } from "./status-bar.js";
import { sanitize, isBinary, collapseOutput } from "./sanitize.js";
import { TurnStateMachine } from "./state-machine.js";
import {
  renderAssistantCard,
  renderToolCard,
  renderErrorCard,
  renderSystemNotice,
  formatToolSummary,
  pickVerb,
} from "./transcript.js";
import { loadKeybindings, matchesBinding } from "./keybindings.js";
import { openExternalEditor } from "./editor.js";
import { SessionStore, type SavedSession } from "./session-store.js";
import { computeUnifiedDiff, renderUnifiedDiff } from "./diff.js";
import { expandFileMentions } from "./mentions.js";
import { scaffoldWorkspace } from "./init.js";

const execFileAsync = promisify(execFile);

// ── Types ──────────────────────────────────────────────────────────────────

export type ReplProviderKind =
  | "scripted"
  | "deepseek"
  | "openai"
  | "openrouter"
  | "ollama"
  | "groq"
  | "cloudbase"
  | "custom";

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
  /** Token budget enforcement mode (--budget-mode; default "context-window"). */
  budgetMode?: "context-window" | "cumulative";
  /** Stream live reasoning/thinking deltas (--show-thinking). */
  showThinking?: boolean;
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

interface PermRule {
  action: "allow" | "deny";
  pattern: string;
  riskLevel: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  description: string;
}

// ── Constants ──────────────────────────────────────────────────────────────

const HELM_HISTORY_FILE = join(homedir(), ".helm_history");
const VALID_RISK_LEVELS = new Set<string>(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);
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

const SPIN_FRAMES = ["✶", "✷", "✸", "✹", "✺", "✹", "✸", "✷"];
const SPIN_VERBS = [
  "Razzmatazzing", "Conjuring", "Percolating", "Marinating",
  "Noodling", "Tinkering", "Finagling", "Cogitating",
];

const EXTRA_DIRECT_COMMANDS: Array<{ name: string; description: string }> = [
  { name: "/model", description: "Show or live-switch the active model (/model [name])" },
  { name: "/config", description: "Show active session configuration (redacts secrets)" },
  { name: "/max-tokens", description: "Show or live-update max output tokens (/max-tokens [n])" },
  { name: "/thinking", description: "Show or toggle live reasoning preview (/thinking [on|off])" },
  { name: "/context", description: "Show token budget breakdown and usage bar" },
  { name: "/diff", description: "Show colorized git diff for workspace or a file (/diff [file])" },
  { name: "/tasks", description: "Show current session task checklist" },
  { name: "/sessions", description: "List saved sessions" },
  { name: "/resume", description: "Resume a saved session by ID or prefix (/resume <id>)" },
  { name: "/export", description: "Export current conversation (/export [path.{md,json}])" },
  { name: "/init", description: "Scaffold .helm/settings.json and memory template (/init [--force])" },
  { name: "/mode", description: "Switch permission mode (interactive|auto-approve|auto-deny|risk-threshold)" },
  { name: "/theme", description: "Switch UI theme (dark|light|high-contrast|no-color)" },
  { name: "/compact", description: "Compact conversation history ([truncate|summarize])" },
  { name: "/expand", description: "Show full text of last collapsed tool output" },
  { name: "/rewind", description: "List or restore checkpoints (/rewind <id> <1-6|action>)" },
  { name: "/checkpoint", description: "Manage checkpoints (list|restore|git|clean)" },
  { name: "/quit", description: "Alias for /exit" },
  { name: "/q", description: "Alias for /exit" },
];

// ── Helpers ────────────────────────────────────────────────────────────────

function parseRiskLevelName(level: string): RiskLevel | null {
  if (!VALID_RISK_LEVELS.has(level)) return null;
  return RiskLevel[level as keyof typeof RiskLevel];
}

function isThemePreset(s: string): s is ThemePreset {
  return (VALID_THEME_PRESETS as readonly string[]).includes(s);
}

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

function visLen(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

function padVis(s: string, width: number): string {
  return s + " ".repeat(Math.max(0, width - visLen(s)));
}

function truncVis(s: string, width: number): string {
  if (visLen(s) <= width) return s;
  let out = ""; let vis = 0; let i = 0;
  while (i < s.length && vis < width - 1) {
    const esc = s.slice(i).match(/^\x1b\[[0-9;]*m/);
    if (esc) { out += esc[0]; i += esc[0].length; continue; }
    out += s[i]; vis++; i++;
  }
  return out + theme.reset + "…";
}

function termCols(): number {
  return process.stdout.columns || 80;
}

function loadJson<T>(path: string): T {
  const fullPath = resolve(path);
  if (!existsSync(fullPath)) throw new Error(`File not found: ${fullPath}`);
  return JSON.parse(readFileSync(fullPath, "utf-8")) as T;
}

function hr(): void { console.log(); }

function helmVersion(): string {
  for (const rel of ["../../package.json", "../package.json"]) {
    try {
      const pkg = new URL(rel, import.meta.url);
      const v = (JSON.parse(readFileSync(pkg, "utf-8")) as { version?: string }).version;
      if (v) return v;
    } catch { /* try next */ }
  }
  return "0.0.0";
}

function formatRiskLabel(level?: RiskLevel): string {
  if (level === undefined) return "MEDIUM";
  return String(level);
}

// ── Welcome Box ────────────────────────────────────────────────────────────

const MASCOT = [
  "     ╱▛▀▀▀▀▀▜╲  ",
  "   ══▟ ◉ ▼ ◉ ▙══",
  "     ╲▙▁▁▁▁▁▟╱  ",
];

const NARROW_BOX = 52;

function renderWelcomeBox(opts: { title: string; greeting: string; cwd: string; tips: string[] }): string {
  const width = Math.max(8, termCols() - 1); // fill terminal width — no 78-char cap
  const inner = width - 2;
  const titleSeg = `─ ${theme.bold(opts.title)}${theme.border(" ")}`;
  const dashes = Math.max(0, inner - visLen(titleSeg));
  const lines: string[] = [];
  lines.push(theme.border("╭") + titleSeg + theme.border("─".repeat(dashes) + "╮"));

  const bRow = (content: string) => theme.border("│") + content + theme.border("│");

  if (width >= NARROW_BOX) {
    // Two-column layout.
    // Row = "│" + " " + l(leftW) + " " + "│" + " " + rt(rightW) + "│"
    //     = 1+1+leftW+1+1+1+rightW+1 = leftW+rightW+6 = width  →  rightW = width-leftW-6
    const leftW = 22;
    const rightW = Math.max(1, width - leftW - 6);
    const left: string[] = ["", ...MASCOT.map((m) => theme.accent(padVis(m, 16))), "", `   ${theme.bold(opts.greeting)}`, ""];
    const right: string[] = [`${theme.bold(theme.accent("Session"))}`, ...opts.tips];
    const rows = Math.max(left.length, right.length);
    for (let r = 0; r < rows; r++) {
      const l = padVis(truncVis(left[r] ?? "", leftW), leftW);
      const sep = theme.dim("│");
      const rt = padVis(truncVis(right[r] ?? "", rightW), rightW);
      lines.push(bRow(" " + l + " " + sep + " " + rt));
    }
  } else {
    // Single-column layout for narrow terminals.
    const center = (s: string) => {
      const vis = visLen(s);
      const lp = Math.max(0, Math.floor((inner - vis) / 2));
      return " ".repeat(lp) + s + " ".repeat(Math.max(0, inner - vis - lp));
    };
    const leftAlign = (s: string) => {
      const t = truncVis(s, inner - 2);
      return " " + t + " ".repeat(Math.max(0, inner - 1 - visLen(t)));
    };
    lines.push(bRow(" ".repeat(inner)));
    for (const m of MASCOT) lines.push(bRow(center(theme.accent(m.trim()))));
    lines.push(bRow(" ".repeat(inner)));
    lines.push(bRow(center(theme.bold(opts.greeting))));
    lines.push(bRow(" ".repeat(inner)));
    for (const tip of opts.tips) {
      lines.push(bRow(tip ? leftAlign(tip) : " ".repeat(inner)));
    }
    lines.push(bRow(" ".repeat(inner)));
  }

  lines.push(theme.border("╰" + "─".repeat(inner) + "╯"));
  lines.push("");
  lines.push(theme.dim(truncVis(opts.cwd, width - 1)));
  return lines.join("\n");
}

// ── Spinner ────────────────────────────────────────────────────────────────

class Spinner {
  private timer: ReturnType<typeof setInterval> | null = null;
  private frame = 0;
  private drawn = false;
  private startMs = 0;
  private label: string;
  private detail = "";

  constructor(verb: string) {
    this.label = `${verb}…`;
  }

  get running(): boolean {
    return this.timer !== null || this.drawn;
  }

  start(): void {
    if (!process.stdout.isTTY || this.timer !== null) return;
    if (this.startMs === 0) this.startMs = Date.now();
    this.render();
    this.timer = setInterval(() => {
      this.frame = (this.frame + 1) % SPIN_FRAMES.length;
      this.redraw();
    }, 120);
    this.timer.unref?.();
  }

  restart(verb?: string): void {
    if (verb) this.label = `${verb}…`;
    this.detail = "";
    if (!this.running) {
      this.start();
    } else if (this.drawn && process.stdout.isTTY) {
      this.redraw();
    }
  }

  setLabel(label: string): void {
    if (this.label === label) return;
    this.label = label;
    if (this.drawn && process.stdout.isTTY) {
      this.redraw();
    }
  }

  setDetail(detail: string): void {
    this.detail = detail;
  }

  private elapsed(): string {
    const s = Math.floor((Date.now() - this.startMs) / 1000);
    return s > 0 ? `${s}s` : "";
  }

  private render(): void {
    const elapsed = this.elapsed();
    const metaParts: string[] = [];
    if (this.detail) metaParts.push(this.detail);
    if (elapsed) metaParts.push(elapsed);
    const suffix = metaParts.length > 0 ? theme.dim(` (${metaParts.join(", ")})`) : "";
    const glyph = SPIN_FRAMES[this.frame] ?? "✶";
    process.stdout.write(theme.accent(`${glyph} ${this.label}`) + suffix + "\n");
    this.drawn = true;
  }

  private redraw(): void {
    if (!this.drawn) return;
    process.stdout.write("\x1b[1A\x1b[0J");
    this.render();
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.drawn && process.stdout.isTTY) { process.stdout.write("\x1b[1A\x1b[0J"); this.drawn = false; }
  }

  printAbove(line: string): void {
    if (this.drawn && process.stdout.isTTY) {
      process.stdout.write("\x1b[1A\x1b[0J");
      console.log(line);
      this.render();
    } else {
      console.log(line);
    }
  }
}

let activeSpinner: Spinner | null = null;

function emit(line: string): void {
  if (activeSpinner) activeSpinner.printAbove(line);
  else console.log(line);
}

// ── Status Bar ─────────────────────────────────────────────────────────────

interface StatusState {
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

const statusState: StatusState = {
  model: "", mode: "interactive", contextPct: 0,
  cost: null, durationMs: 0, currentTool: null, bgTasks: 0, turnStart: 0, thinkingChars: 0,
};
let statusTimer: ReturnType<typeof setInterval> | null = null;
let statusPaused = false;

function printStatusBar(): void {
  if (statusPaused || !process.stdout.isTTY) return;
  const cols = termCols();
  const bar = renderStatusBar({ theme, cols, ...statusState });
  // Print the status bar as a regular scrollback line immediately before the
  // Composer frame. In-place overwriting via cursor repositioning is unreliable
  // in a scrolling REPL because the cursor is never at a known absolute row.
  process.stdout.write(bar + "\n");
}

// paintStatusBar is a no-op alias kept so journal-interceptor call sites compile
// without changes; reprompt() is the only place that actually prints the bar.
function paintStatusBar(): void { /* intentionally empty — bar is printed in reprompt() */ }

function startStatusTimer(): void {
  // No-op: in scrolling-REPL mode the status bar is re-printed on each reprompt,
  // so a 1-second timer that tries to overwrite it would corrupt the scrollback.
}

function stopStatusTimer(): void {
  if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
}

// ── Token counter helper ──────────────────────────────────────────────────

async function createTokenCounter(
  providerKind?: ReplProviderKind,
): Promise<TokenCounter> {
  if (providerKind && providerKind !== "scripted" && providerKind !== "ollama") {
    try {
      const mod = await import("@helm/provider-deepseek");
      return new mod.OpenAITokenCounter();
    } catch {
      // Fallback to CharTokenCounter when tokenizer package unavailable
    }
  }
  return new CharTokenCounter();
}

// ── REPL ───────────────────────────────────────────────────────────────────

export async function startRepl(config: ReplConfig): Promise<void> {
  Object.assign(statusState, {
    model: "",
    mode: "interactive",
    contextPct: 0,
    cost: null,
    durationMs: 0,
    currentTool: null,
    bgTasks: 0,
    turnStart: 0,
    thinkingChars: 0,
  });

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
  const budgetMode: "context-window" | "cumulative" = config.budgetMode ?? "context-window";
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
          throw new Error(`Invalid permission rule riskLevel "${rule.riskLevel}" for pattern "${rule.pattern}"`);
        }
        if (rule.action === "deny") {
          permissionRuntime.deny({ pattern: rule.pattern, riskLevel: parsedRisk, description: rule.description });
        } else {
          permissionRuntime.allow({ pattern: rule.pattern, riskLevel: parsedRisk, description: rule.description });
        }
      }
    }
    if (config.nonInteractive) {
      permissionPolicy = { strategy: config.nonInteractive, riskThreshold: config.riskThreshold };
    }

    // ── Tools ─────────────────────────────────────────────────────────────
    const toolRuntime = new ToolRuntime(permissionRuntime, permissionPolicy);
    let workspaceGuard: WorkspaceGuard;
    let taskStore = new TaskStore();
    if (config.toolsPath) {
      workspaceGuard = new WorkspaceGuard(workspaceRoot);
      interface ToolDef { name: string; description: string; parameters: Record<string, unknown>; riskLevel?: "LOW"|"MEDIUM"|"HIGH"|"CRITICAL"; }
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
          async execute(args) { return JSON.stringify(Object.entries(args).map(([k, v]) => `${k}=${v}`)); },
        });
      }
    } else {
      workspaceGuard = registerFileTools(toolRuntime, workspaceRoot);
      if (!config.noBash) {
        registerBashTool(toolRuntime, workspaceRoot);
      }
      if (!config.noGit) {
        registerGitTools(toolRuntime, workspaceRoot, workspaceGuard);
      }
      taskStore = registerTaskTools(toolRuntime);
      if (!config.noWebFetch) {
        registerWebFetchTool(toolRuntime);
      }
      // Only auto-allow read-only built-in tools when no explicit --perms file was supplied.
      // Mutating tools (write, edit, multi_edit, delete_file, bash, web_fetch) go through policy or interactive approval.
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
          emit(renderSystemNotice(`MCP server "${r.serverName}" failed: ${r.error}`, theme));
        } else {
          emit(renderSystemNotice(`MCP server "${r.serverName}" connected`, theme));
        }
      }
      // Register MCP tools without blindly allow-listing them.
      for (const tool of mcpRegistry.tools()) {
        toolRuntime.replace(tool);
      }
    }

    // ── Plugins ───────────────────────────────────────────────────────────
    pluginsLoaded = true;
    const pluginResults = await pluginLoader.loadAll();
    for (const r of pluginResults) {
      if (r.status === "failed") {
        emit(renderSystemNotice(`Plugin "${r.pluginName}" failed: ${r.error}`, theme));
      }
    }
    // Register plugin tools without blindly allow-listing them.
    for (const tool of pluginLoader.getTools()) {
      toolRuntime.replace(tool);
    }

    // ── Runtime State (declared early for closures) ───────────────────────
    let replClosing = false;
    let messageHistory: MessageRecord[] = [];
    let turnCount = 0;
    let hookRuntimeRef: HookRuntime | null = null;
    let lastCollapsedToolOutput: { toolName: string; output: string } | null = null;
    let activeTurnController: AbortController | null = null;
    let activeTurnPromise: Promise<void> | null = null;
    let pendingApproval: { toolName: string; resolve: (answer: string) => void } | null = null;
    const preEditSnapshots = new Map<string, FileSnapshot>();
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
      activeSpinner?.stop();
      if (sm.canSend("waiting_approval")) sm.send("waiting_approval");

      const argsPreview = JSON.stringify(info.args);
      const shortArgs = argsPreview.length > 160 ? argsPreview.slice(0, 159) + "…" : argsPreview;
      console.log("");
      console.log(theme.warning(`⚠ Permission required: ${theme.bold(info.toolName)} [risk: ${formatRiskLabel(info.riskLevel)}]`));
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
          description: `Approved for session via prompt`,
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
      statusState.mode = permissionPolicy?.strategy ?? "interactive";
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

    // ── Skills ────────────────────────────────────────────────────────────
    const skillRegistry = new SkillRegistry({ journal, runId });

    const builtinSkills = createBuiltinSkills({
      getToolNames: () => toolRuntime.getToolNames(),
      getMessageCount: () => messageHistory.length,
      getTurnCount: () => turnCount,
      providerName: config.providerName,
      journalPath,
      getPlugins: () => pluginLoader.getLoadedPlugins().map((p) => ({
        name: p.name, version: p.version, toolCount: p.tools.length,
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
        return { rules, bypassTrust: config.bypassHookTrust ?? false, disabled: config.noHooks ?? false };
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
        statusState.contextPct = 0;
        return Math.max(0, count - (SYSTEM_MESSAGE ? 1 : 0));
      },
      close: () => { replClosing = true; },
      registry: skillRegistry,
      getStreamingBus: () => streamingBus,
    });
    for (const skill of builtinSkills) skillRegistry.register(skill);

    // Plugin skills (from plugin module implementations)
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

    // User skill files (~/.helm/skills/)
    const userSkillEntries = await loadUserSkills();
    for (const entry of userSkillEntries) {
      if (entry.skill) {
        skillRegistry.register(entry.skill);
      } else if (entry.result.status === "failed") {
        emit(renderSystemNotice(`Skill file "${entry.result.skillName}" failed: ${entry.result.error}`, theme));
      }
    }

    // ── Token Counter, ContextBuilder & Compaction ────────────────────────
    const tokenCounter = await createTokenCounter(providerKind);
    const contextBuilder = new ContextBuilder(tokenCounter);
    const tokenBudget = new TokenBudget(config.tokenBudgetMax ?? 128_000);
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

    if (config.promptFile) {
      promptBuilder.useTemplateFile(config.promptFile);
    }
    if (config.promptVars && Object.keys(config.promptVars).length > 0) {
      promptBuilder.setVariables(config.promptVars);
    }
    if (config.outputStyle) {
      promptBuilder.applyOutputStyle(config.outputStyle);
    }
    if (config.appendPrompt) {
      promptBuilder.append(config.appendPrompt);
    }
    if (config.systemPrompt !== undefined) {
      promptBuilder.setSystemPromptOverride(config.systemPrompt);
    }

    const builtPrompt = promptBuilder.build();
    const SYSTEM_MESSAGE: MessageRecord | null =
      builtPrompt.content ? { role: "system", content: builtPrompt.content } : null;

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
        emit(renderErrorCard(`Failed to resume session: ${err instanceof Error ? err.message : String(err)}`, theme));
      }
      if (loaded) {
        activeSessionId = loaded.id;
        activeSessionCreatedAt = loaded.createdAt;
        turnCount = loaded.turnCount;
        tokenBudget.reset();
        taskStore.replace([]);
        seenRuleSources.clear();
        lastCollapsedToolOutput = null;
        if (loaded.messages.length > 0) {
          messageHistory =
            SYSTEM_MESSAGE && loaded.messages[0]?.role !== "system"
              ? [{ ...SYSTEM_MESSAGE }, ...loaded.messages]
              : [...loaded.messages];
        }
        emit(renderSystemNotice(`Resumed session ${loaded.id} (${loaded.turnCount} turn(s))`, theme));
      } else if (config.resumeSessionId) {
        emit(renderSystemNotice(`Session "${config.resumeSessionId}" not found; starting a new session.`, theme));
      }
    }

    // ── Streaming integration ─────────────────────────────────────────────
    const streamingBus = config.streamingBus;
    let streamedTextThisTurn = false;
    let streamedTextEndedWithNewline = true;
    let streamingThinkingActive = false;
    let thinkingCharsThisInnerTurn = 0;
    let lastInnerTurnRestarted = 0;

    const resetInnerTurnStreamState = (): void => {
      streamedTextThisTurn = false;
      streamedTextEndedWithNewline = true;
      streamingThinkingActive = false;
      thinkingCharsThisInnerTurn = 0;
      statusState.thinkingChars = 0;
    };

    const flushStreamLineBreak = (): void => {
      if (streamingThinkingActive) {
        process.stdout.write("\n");
        streamingThinkingActive = false;
      } else if (streamedTextThisTurn && !streamedTextEndedWithNewline) {
        process.stdout.write("\n");
        streamedTextEndedWithNewline = true;
      }
    };

    const handleInnerTurnStart = (innerIdx: number): void => {
      if (innerIdx <= 0 || innerIdx <= lastInnerTurnRestarted) return;
      lastInnerTurnRestarted = innerIdx;
      flushStreamLineBreak();
      resetInnerTurnStreamState();
      if (activeSpinner) {
        const nextVerb = SPIN_VERBS[(turnCount + innerIdx) % SPIN_VERBS.length]!;
        activeSpinner.restart(nextVerb);
      }
    };

    const unsubscribeStreaming = streamingBus?.on((event) => {
      if (activeTurnController?.signal.aborted) return;
      if (event.type === "turn_start") {
        if (event.turnIndex > 0) {
          handleInnerTurnStart(event.turnIndex);
        } else {
          flushStreamLineBreak();
          resetInnerTurnStreamState();
        }
      } else if (event.type === "thinking_delta") {
        thinkingCharsThisInnerTurn += event.text.length;
        statusState.thinkingChars = thinkingCharsThisInnerTurn;
        if (showThinking) {
          activeSpinner?.stop();
          if (!streamingThinkingActive) {
            if (streamedTextThisTurn && !streamedTextEndedWithNewline) {
              process.stdout.write("\n");
              streamedTextEndedWithNewline = true;
            }
            process.stdout.write(theme.dim("💭 "));
            streamingThinkingActive = true;
          }
          process.stdout.write(theme.dim(event.text));
        } else {
          activeSpinner?.setDetail(`${thinkingCharsThisInnerTurn} chars`);
          activeSpinner?.setLabel("Thinking…");
        }
      } else if (event.type === "text_delta") {
        activeSpinner?.stop();
        if (streamingThinkingActive) {
          process.stdout.write("\n" + theme.dim("──") + "\n");
          streamingThinkingActive = false;
        }
        streamedTextThisTurn = true;
        streamedTextEndedWithNewline = event.text.endsWith("\n");
        process.stdout.write(event.text);
      }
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
      emit(renderSystemNotice("Git checkpoints enabled (use /checkpoint git [stash|commit] [msg])", theme));
    }

    // ── Status bar initial state ──────────────────────────────────────────
    statusState.model = modelName;
    statusState.mode = permissionPolicy?.strategy ?? "interactive";
    statusState.contextPct = 0;
    statusState.cost = null;

    // ── Journal interceptor ───────────────────────────────────────────────
    const pendingCalls = new Map<string, { name: string; args: Record<string, unknown>; startMs: number }>();
    const originalAppend = journal.append.bind(journal);
    journal.append = async function(event) {
      const e = event as Record<string, unknown>;
      switch (e.type) {
        case "turn:start": {
          const innerIdx = typeof e.turnIndex === "number" ? e.turnIndex : 0;
          handleInnerTurnStart(innerIdx);
          break;
        }
        case "assistant:text": {
          if (streamedTextThisTurn) break;
          flushStreamLineBreak();
          const text = String(e.content ?? "").trim();
          if (text) emit(theme.bold("● ") + text);
          break;
        }
        case "tool:call": {
          flushStreamLineBreak();
          const toolName = String(e.toolName ?? "");
          const args = (e.args as Record<string, unknown>) ?? {};
          const rawId = typeof e.toolCallId === "string" && e.toolCallId ? e.toolCallId : "";
          const callKey = rawId || `${String(e.runId ?? "")}_${toolName}_${pendingCalls.size}`;
          pendingCalls.set(callKey, { name: toolName, args, startMs: Date.now() });
          statusState.currentTool = toolName;
          paintStatusBar();
          break;
        }
        case "tool:result": {
          const toolName = String(e.toolName ?? "");
          const rawId = typeof e.toolCallId === "string" && e.toolCallId ? e.toolCallId : "";
          let matchedKey = rawId && pendingCalls.has(rawId) ? rawId : "";
          if (!matchedKey) {
            const fallbackPrefix = `${String(e.runId ?? "")}_${toolName}`;
            for (const [k, v] of pendingCalls) {
              if (k === fallbackPrefix || k.startsWith(`${fallbackPrefix}_`) || v.name === toolName) {
                matchedKey = k;
                break;
              }
            }
          }
          const pending = matchedKey ? pendingCalls.get(matchedKey) : undefined;
          if (matchedKey) pendingCalls.delete(matchedKey);

          const raw = String(e.output ?? "");
          const success = !raw.startsWith("Error:");
          const collapseRes = isBinary(Buffer.from(raw)) ? { text: "[Binary output]", collapsed: false } : collapseOutput(raw);
          const cleaned = sanitize(collapseRes.text);
          const summary = formatToolSummary(toolName, cleaned);
          const durationMs = pending ? Date.now() - pending.startMs : 0;

          emit(renderToolCard({
            name: toolName,
            args: pending?.args,
            success,
            durationMs,
            summary: summary || undefined,
          }, theme));
          if (collapseRes.collapsed) {
            emit(theme.dim("  (output collapsed — run /expand to view full output)"));
          }
          if (pendingCalls.size === 0) {
            statusState.currentTool = null;
          } else {
            const nextPending = pendingCalls.values().next().value;
            statusState.currentTool = nextPending?.name ?? null;
          }
          paintStatusBar();
          break;
        }
        case "compaction":
          emit(renderSystemNotice(`Compaction: msgs ${e.messageCountBefore}→${e.messageCountAfter}`, theme));
          break;
        case "error":
          emit(renderErrorCard(String(e.message), theme));
          break;
        case "run:cancelled":
          emit(theme.dim(`⏹ Cancelled: ${e.reason}`));
          break;
        case "plugin:load":
          emit(renderSystemNotice(`Plugin "${e.pluginName}" v${e.pluginVersion} loaded (${e.toolCount} tools)`, theme));
          break;
        case "plugin:error":
          emit(renderSystemNotice(`Plugin "${e.pluginName}" error: ${e.message}`, theme));
          break;
        case "skill:call":
          break;
        case "skill:error":
          emit(renderSystemNotice(`Skill "/${e.skillName}" error: ${e.message}`, theme));
          break;
        case "memory:load":
          break;
        case "memory:write":
          emit(renderSystemNotice(`Memory written (${e.memoryType}${e.trigger ? `, trigger=${e.trigger}` : ""})`, theme));
          break;
        case "memory:clear":
          emit(renderSystemNotice(`Memory cleared (scope=${e.scope})`, theme));
          break;
        case "checkpoint:create":
          emit(renderSystemNotice(`Checkpoint ${e.checkpointId} (${e.checkpointType})`, theme));
          break;
        case "checkpoint:restore":
          emit(renderSystemNotice(`Restored to ${e.checkpointId} (${e.action})`, theme));
          break;
        case "checkpoint:summarize":
          emit(renderSystemNotice(`Summarized (${e.direction}): msgs ${e.messageCountBefore}→${e.messageCountAfter}`, theme));
          break;
      }
      if (!journalClosed) {
        await originalAppend(event);
      }
    };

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

    // Build Compaction AFTER memory and session:start hook augmentations so it
    // preserves the complete, final SYSTEM_MESSAGE.
    rebuildCompaction();

    // ── History ───────────────────────────────────────────────────────────
    const historyLines: string[] = [];
    try {
      if (existsSync(HELM_HISTORY_FILE)) {
        historyLines.push(...readFileSync(HELM_HISTORY_FILE, "utf-8").split("\n").filter((l) => l.trim()));
      }
    } catch { /* non-fatal */ }

    // ── Readline + frame ──────────────────────────────────────────────────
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

    const reprompt = (): void => {
      if (replClosing) return;
      try {
        printStatusBar();
        frame.open(() => rl.prompt());
      } catch {
        // readline may have been closed between the guard and the call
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
      statusState.contextPct = Math.min(100, Math.round((estimated / tokenBudget.maxTokens) * 100));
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

    // ── Completion menu state ─────────────────────────────────────────────
    interface MenuEntry { name: string; description: string }
    const menuState = { active: false, entries: [] as MenuEntry[], selected: 0, lineCount: 0 };

    function buildMenuEntries(): MenuEntry[] {
      const entries: MenuEntry[] = [];
      for (const s of skillRegistry.list()) {
        entries.push({ name: `/${s.name}`, description: s.description });
      }
      for (const extra of EXTRA_DIRECT_COMMANDS) {
        if (!entries.some((e) => e.name === extra.name)) {
          entries.push(extra);
        }
      }
      return entries;
    }

    function renderCompletionMenu(): void {
      if (!isTTY) return;
      const entries = menuState.entries;
      if (entries.length === 0) return;
      const maxRows = Math.min(entries.length, Math.max(5, Math.min(10, (process.stdout.rows || 24) - 6)));
      let start = 0;
      if (entries.length > maxRows) {
        start = Math.max(0, Math.min(entries.length - maxRows, menuState.selected - Math.floor(maxRows / 2)));
      }
      const visible = entries.slice(start, start + maxRows);
      const maxNameLen = Math.max(...entries.map((e) => e.name.length));
      const cols = Math.min(80, Math.max(20, (process.stdout.columns || 80) - 1));
      const lines: string[] = [];
      for (let i = 0; i < visible.length; i++) {
        const entryIdx = start + i;
        const e = visible[i]!;
        const name = e.name.padEnd(maxNameLen);
        const line = entryIdx === menuState.selected
          ? theme.accent("▸ ") + theme.bold(name) + "  " + e.description
          : "  " + theme.dim(name) + "  " + theme.dim(e.description);
        lines.push(truncVis(line, cols));
      }
      if (entries.length > maxRows) {
        const counter = ` (${menuState.selected + 1}/${entries.length}) `;
        const dashes = Math.max(0, cols - counter.length);
        lines.push(theme.dim("─".repeat(dashes) + counter));
      } else {
        lines.push(theme.dim("─".repeat(cols)));
      }
      menuState.lineCount = lines.length;
      process.stdout.write("\n" + lines.map((l) => `\x1b[2K${l}`).join("\n"));
      const col = visLen(rl.getPrompt()) + rl.line.length;
      process.stdout.write(`\x1b[${lines.length}A\r` + (col > 0 ? `\x1b[${col}C` : ""));
    }

    function eraseCompletionMenu(alreadyNewlined = false): void {
      if (!isTTY || menuState.lineCount <= 0) {
        menuState.lineCount = 0;
        return;
      }
      if (alreadyNewlined) {
        process.stdout.write("\r\x1b[0J");
      } else {
        process.stdout.write("\r\x1b[1B\x1b[0J\x1b[1A");
      }
      menuState.lineCount = 0;
    }

    function activateMenu(): void {
      if (!isTTY) return;
      frame.close();
      menuState.active = true;
      menuState.entries = buildMenuEntries();
      menuState.selected = 0;
      renderCompletionMenu();
    }

    function deactivateMenu(restoreFrame = true, alreadyNewlined = false): void {
      menuState.active = false;
      eraseCompletionMenu(alreadyNewlined);
      const rlI = rl as unknown as { _refreshLine: () => void };
      if (restoreFrame && !replClosing) {
        rlI._refreshLine();
        frame.resume();
      }
    }

    const DIRECT_COMMANDS = EXTRA_DIRECT_COMMANDS.map((c) => c.name);
    const COMMANDS = Array.from(new Set([
      ...DIRECT_COMMANDS,
      ...skillRegistry.list().map((s) => `/${s.name}`),
    ]));

    const openEditor = () => {
      const rlI = rl as unknown as readline.Interface & { line: string; cursor: number; _refreshLine: () => void };
      openExternalEditor({
        rl: rlI,
        frame,
        onStatusPause: () => { statusPaused = true; stopStatusTimer(); },
        onStatusResume: () => { statusPaused = false; startStatusTimer(); paintStatusBar(); },
      });
    };

    const onKeypress = (_chunk: unknown, key?: { name?: string; ctrl?: boolean; shift?: boolean; sequence?: string }) => {
      if (!key || pendingApproval) return;

      // ── Completion menu navigation ────────────────────────────────────
      if (menuState.active) {
        const rlI = rl as unknown as { line: string; cursor: number; historyIndex?: number; _refreshLine: () => void };
        if (key.name === "up" || key.name === "down") {
          const delta = key.name === "up" ? -1 : 1;
          menuState.selected = (menuState.selected + delta + menuState.entries.length) % menuState.entries.length;
          // Restore "/" after readline's own history navigation runs
          setImmediate(() => {
            if (!menuState.active) return;
            rlI.historyIndex = -1;
            rlI.line = "/";
            rlI.cursor = 1;
            eraseCompletionMenu();
            rlI._refreshLine();
            renderCompletionMenu();
          });
          return;
        }
        if (key.name === "return") {
          // Handled inside rl.on("line") so readline never emits a duplicate line event.
          return;
        }
        if (key.name === "escape" || matchesBinding(key, keybindings.get("escape") ?? [])) {
          deactivateMenu();
          return;
        }
        deactivateMenu();
      }

      // Show completion menu when "/" is the only character on the line
      if (!key.ctrl && isTTY) {
        const rlI = rl as unknown as { line: string };
        setImmediate(() => {
          if (rlI.line === "/" && !menuState.active && !pendingApproval && !replClosing) {
            activateMenu();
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
        // Single-line paste (no inner newlines): leave readline buffer untouched.
        if (echoedRows === 0) {
          pastePrefix = "";
          return;
        }
        const prefix = pastePrefix;
        pastePrefix = "";
        const block = prefix && rawBlock.startsWith(prefix) ? rawBlock.slice(prefix.length) : rawBlock;
        const placeholder = pastePlaceholder(block, ++pasteSeq);
        pastedBlocks.set(placeholder, block);
        const nextLine = prefix + placeholder;
        const rlI = rl as unknown as { line: string; cursor: number; _refreshLine: () => void };
        rlI.line = nextLine;
        rlI.cursor = nextLine.length;
        if (isTTY) {
          // Layout when paste ends (cursor on tail row):
          //   [status bar]          ← row -(echoedRows+3) from cursor
          //   [top rule]            ← row -(echoedRows+2)
          //   [prompt + line1]      ← row -(echoedRows+1)
          //   line2 .. lineN        ← echoedRows-1 rows
          //   [tail]                ← cursor here (row 0)
          //
          // Move up (echoedRows+2) to land on the top rule row, then
          // erase to end-of-screen so status bar stays intact.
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

      // Configured openEditor binding
      const openEditorBindings = keybindings.get("openEditor") ?? [];
      if (openEditorBindings.length > 0 && matchesBinding(key, openEditorBindings)) {
        openEditor();
        return;
      }

      // Ctrl+X Ctrl+E chord
      if (key.ctrl && key.name === "x") { ctrlXPending = true; return; }
      if (ctrlXPending) {
        ctrlXPending = false;
        if (key.ctrl && key.name === "e") {
          openEditor();
          return;
        }
      }

      // Tab completion for slash commands
      if (matchesBinding(key, keybindings.get("tabComplete") ?? [])) {
        const rlI = rl as unknown as { line: string; cursor: number; _refreshLine: () => void };
        if (rlI.line.startsWith("/")) {
          const matches = COMMANDS.filter((c) => c.startsWith(rlI.line));
          if (matches.length === 1) {
            rlI.line = matches[0]!;
            rlI.cursor = matches[0]!.length;
            rlI._refreshLine();
          } else if (matches.length > 1) {
            emit(theme.dim(matches.join("  ")));
          }
        }
      }
    };
    process.stdin.on("keypress", onKeypress);

    // ── Ctrl-C handling (idle + active turn + approval + menu) ────────────
    let lastIdleSigintMs = 0;
    let lastSigintHandledMs = 0;
    const onSigint = () => {
      const now = Date.now();
      if (now - lastSigintHandledMs < 50) return;
      lastSigintHandledMs = now;

      if (menuState.active) {
        deactivateMenu();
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
          activeSpinner?.stop();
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
        process.stdout.write((isTTY ? "\n\x1b[2K" : "\n") + theme.dim("Press Ctrl-C again to exit (or /exit).") + "\n");
        reprompt();
      }
    };
    process.on("SIGINT", onSigint);
    rl.on("SIGINT", onSigint);

    // ── Welcome box ───────────────────────────────────────────────────────
    const home = homedir();
    const tilde = (p: string): string => home && p.startsWith(home) ? "~" + p.slice(home.length) : p;
    const toolNames = toolRuntime.getToolNames();
    const tips: string[] = [
      `${theme.dim("Provider")}  ${config.providerName}`,
      `${theme.dim("Tools")}     ${toolNames.length}`,
    ];
    if (pluginLoader.count > 0) tips.push(`${theme.dim("Plugins")}   ${pluginLoader.count}`);
    if (config.configPath) tips.push(`${theme.dim("Config")}    ${tilde(config.configPath)}`);
    tips.push(`${theme.dim("Journal")}   ${tilde(journalPath)}`);
    const hookCount = Object.values(hookRuntime.getConfig().hooks).reduce((sum, rules) => sum + (rules?.length ?? 0), 0);
    if (hookCount > 0) tips.push(`${theme.dim("Hooks")}     ${hookCount} rule(s)`);
    if (memoryStore) {
      const memSummary = memoryStore.summary();
      const memTotal = memSummary.instructions + memSummary.auto + memSummary.rules;
      if (memTotal > 0) tips.push(`${theme.dim("Memory")}    ${memTotal} entry/ies`);
    }
    tips.push("");
    tips.push(theme.italic(theme.dim("/help for commands")));

    const welcomeBoxOpts = { title: `Helm v${helmVersion()}`, greeting: "Welcome back!", cwd: tilde(workspaceRoot), tips };

    let welcomeLineCount = 0;
    let welcomeActive = true;

    function printWelcome(): void {
      const box = renderWelcomeBox(welcomeBoxOpts);
      const lines = box.split("\n");
      welcomeLineCount = lines.length + 2; // +1 leading blank line, +1 trailing blank line
      process.stdout.write("\n" + box + "\n\n");
    }

    function redrawWelcome(): void {
      if (!welcomeActive || !process.stdout.isTTY) return;
      frame.close();
      const eraseRows = welcomeLineCount + 3; // +status bar +top rule +prompt row
      process.stdout.write(`\r\x1b[${eraseRows}A\x1b[0J`);
      printWelcome();
      reprompt();
    }

    printWelcome();
    reprompt();
    process.stdout.on("resize", redrawWelcome);

    // ── Helpers for commands ──────────────────────────────────────────────
    function makeSkillContext() {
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
    }

    const runManualCompaction = async (strategyOverride?: CompactionStrategy): Promise<void> => {
      const strategy = strategyOverride ?? config.compaction ?? "truncate";
      try {
        const compactor = new Compaction({
          strategy,
          provider: config.provider,
          tokenCounter,
          keepRecentTurns: config.compactionKeepTurns,
          systemPrompt: SYSTEM_MESSAGE?.content ?? null,
        });
        const compacted = await compactor.compact(
          messageHistory as unknown as Message[],
          toolRuntime.list(),
        );
        if (!compacted.didCompact) {
          emit(renderSystemNotice(`Nothing to compact (${compacted.messageCountBefore} messages).`, theme));
          return;
        }
        messageHistory = compacted.messages as MessageRecord[];
        updateContextPct();
        await journal.append({
          type: "compaction",
          runId,
          turnIndex: turnCount,
          strategy: compacted.strategyUsed ?? strategy,
          messageCountBefore: compacted.messageCountBefore,
          messageCountAfter: compacted.messageCountAfter,
          tokensEstimatedBefore: compacted.tokensEstimatedBefore,
          tokensEstimatedAfter: compacted.tokensEstimatedAfter,
          timestamp: Date.now(),
        });
      } catch (err) {
        emit(renderErrorCard(`Compaction failed: ${err instanceof Error ? err.message : String(err)}`, theme));
      }
    };

    const handleRewindAction = async (cpId: string, actionArg: string): Promise<void> => {
      const actionMap: Record<string, "code+conversation" | "conversation" | "code" | "summarize_from" | "summarize_up_to" | "cancel"> = {
        "1": "code+conversation",
        "code+conversation": "code+conversation",
        "2": "conversation",
        "conversation": "conversation",
        "3": "code",
        "code": "code",
        "4": "summarize_from",
        "summarize_from": "summarize_from",
        "5": "summarize_up_to",
        "summarize_up_to": "summarize_up_to",
        "6": "cancel",
        "cancel": "cancel",
      };
      const action = actionMap[actionArg];
      if (!action) {
        console.log("Usage: /rewind <checkpoint-id> <1-6|code+conversation|conversation|code|summarize_from|summarize_up_to|cancel>");
        return;
      }
      if (action === "cancel") {
        console.log(theme.dim("Rewind cancelled."));
        return;
      }
      const result = checkpointMgr.restore(cpId, action);
      if (!result) {
        console.log(theme.dim(`Checkpoint "${cpId}" not found.`));
        return;
      }

      if (action === "summarize_from" || action === "summarize_up_to") {
        const sysCount = SYSTEM_MESSAGE ? 1 : 0;
        const boundary = Math.max(sysCount, Math.min(messageHistory.length, result.conversationIndex));
        const beforeCount = messageHistory.length;
        const compactor = new Compaction({
          strategy: config.compaction ?? "truncate",
          provider: config.provider,
          tokenCounter,
          keepRecentTurns: 1,
          systemPrompt: null,
        });
        if (action === "summarize_from") {
          const head = messageHistory.slice(0, boundary);
          const tail = messageHistory.slice(boundary);
          const compacted = await compactor.compact(tail as unknown as Message[], toolRuntime.list());
          if (!compacted.didCompact) {
            console.log(theme.dim(`Not enough turns to summarize from ${cpId} (${tail.length} messages).`));
            return;
          }
          messageHistory = [...head, ...(compacted.messages as MessageRecord[])];
        } else {
          const sys = messageHistory.slice(0, sysCount);
          const target = messageHistory.slice(sysCount, boundary);
          const tail = messageHistory.slice(boundary);
          const compacted = await compactor.compact(target as unknown as Message[], toolRuntime.list());
          if (!compacted.didCompact) {
            console.log(theme.dim(`Not enough turns to summarize up to ${cpId} (${target.length} messages).`));
            return;
          }
          messageHistory = [...sys, ...(compacted.messages as MessageRecord[]), ...tail];
        }
        updateContextPct();
        await journal.append({
          type: "checkpoint:summarize",
          runId,
          checkpointId: cpId,
          direction: action === "summarize_from" ? "from_here" : "up_to_here",
          messageCountBefore: beforeCount,
          messageCountAfter: messageHistory.length,
          timestamp: Date.now(),
        });
        return;
      }

      if (action === "code+conversation" || action === "conversation") {
        const minLen = SYSTEM_MESSAGE ? 1 : 0;
        const targetLen = Math.max(minLen, Math.min(messageHistory.length, result.conversationIndex));
        messageHistory = messageHistory.slice(0, targetLen);
        updateContextPct();
      }
      await journal.append({
        type: "checkpoint:restore",
        runId,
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
          emit(renderErrorCard(`Restore error for ${e.path}: ${e.error}`, theme));
        }
      }
    };

    // ── Input processing ──────────────────────────────────────────────────
    const processInput = async (input: string): Promise<void> => {
      if (replClosing) return;
      const trimmed = input.trim();
      historyLines.push(trimmed);
      if (welcomeActive) {
        welcomeActive = false;
        process.stdout.removeListener("resize", redrawWelcome);
      }

      if (trimmed.startsWith("/")) {
        const parts = trimmed.split(/\s+/);
        const cmd = parts[0]!.toLowerCase();

        switch (cmd) {
          case "/quit": case "/q":
            replClosing = true;
            console.log(theme.bold("Goodbye."));
            rl.close();
            return;

          case "/model": {
            const nextModel = parts.slice(1).join(" ").trim();
            if (!nextModel) {
              const rawSuffix = rawModelName && rawModelName !== modelName ? ` (raw: ${rawModelName})` : "";
              console.log(theme.dim(`Provider: ${providerKind}, Model: ${modelName}${rawSuffix}`));
            } else {
              if (config.onSwitchModel) {
                config.onSwitchModel(nextModel);
              } else {
                (config.provider as { setModel?: (m: string) => void }).setModel?.(nextModel);
              }
              rawModelName = nextModel;
              const resolvedModel = (config.provider as { getModel?: () => string }).getModel?.();
              modelName = resolvedModel ?? nextModel;
              usageTracker.setModel(nextModel);
              statusState.model = modelName;
              paintStatusBar();
              console.log(theme.dim(`Model switched to: ${nextModel}`));
            }
            hr(); reprompt(); return;
          }

          case "/config": {
            const effectiveMaxTokens = config.getMaxTokens?.() ?? activeMaxTokens;
            const modelDisplay = rawModelName && rawModelName !== modelName
              ? `${modelName} (raw: ${rawModelName})`
              : modelName;
            const riskSuffix = permissionPolicy?.riskThreshold
              ? ` (threshold: ${formatRiskLabel(permissionPolicy.riskThreshold)})`
              : "";
            console.log(theme.bold("Session Configuration"));
            console.log(theme.dim(`  Provider:       ${providerKind} (${config.providerName})`));
            console.log(theme.dim(`  Base URL:       ${config.baseUrl ?? "(preset default)"}`));
            console.log(theme.dim(`  Model:          ${modelDisplay}`));
            console.log(theme.dim(`  Max Tokens:     ${effectiveMaxTokens ?? "(provider default)"}`));
            console.log(theme.dim(`  Token Budget:   ${tokenBudget.maxTokens} (${budgetMode})`));
            console.log(theme.dim(`  Compaction:     ${config.compaction ? `${config.compaction} (keep ${config.compactionKeepTurns})` : "disabled"}`));
            console.log(theme.dim(`  Mode:           ${statusState.mode}${riskSuffix}`));
            console.log(theme.dim(`  Thinking:       ${showThinking ? "on" : "off"}`));
            console.log(theme.dim(`  Retries:        ${config.retries ?? 2}`));
            console.log(theme.dim(`  Parallel Tools: ${!config.noParallelTools ? "on" : "off"}`));
            console.log(theme.dim(`  Workspace:      ${workspaceRoot}`));
            if (config.configPath) {
              console.log(theme.dim(`  Settings File:  ${config.configPath}`));
            }
            hr(); reprompt(); return;
          }

          case "/max-tokens": {
            const rawVal = parts[1]?.trim();
            if (!rawVal) {
              const current = config.getMaxTokens?.() ?? activeMaxTokens;
              console.log(theme.dim(`Max output tokens: ${current ?? "(provider default)"}`));
            } else {
              const v = Number(rawVal);
              if (!Number.isInteger(v) || v <= 0) {
                console.log("Usage: /max-tokens <positive-integer>");
              } else {
                try {
                  if (config.onSetMaxTokens) {
                    config.onSetMaxTokens(v);
                  } else {
                    (config.provider as { setMaxTokens?: (n: number) => void }).setMaxTokens?.(v);
                  }
                  activeMaxTokens = v;
                  console.log(theme.dim(`Max output tokens set to: ${v}`));
                } catch (err) {
                  emit(renderErrorCard(`Failed to set max tokens: ${err instanceof Error ? err.message : String(err)}`, theme));
                }
              }
            }
            hr(); reprompt(); return;
          }

          case "/thinking": {
            const arg = parts[1]?.trim().toLowerCase();
            if (!arg) {
              console.log(theme.dim(`Thinking preview: ${showThinking ? "on" : "off"}`));
            } else if (arg === "on" || arg === "true" || arg === "1") {
              showThinking = true;
              console.log(theme.dim("Thinking preview: on"));
            } else if (arg === "off" || arg === "false" || arg === "0") {
              showThinking = false;
              console.log(theme.dim("Thinking preview: off"));
            } else {
              console.log("Usage: /thinking [on|off]");
            }
            hr(); reprompt(); return;
          }

          case "/context": {
            const toolDefs = toolRuntime.list().map((t) => ({
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            }));
            const sysTokens = messageHistory[0]?.role === "system"
              ? tokenCounter.countText(messageHistory[0].content)
              : 0;
            const nonSysMessages = messageHistory.filter((m) => m.role !== "system");
            const nonSysCount = nonSysMessages.length;
            const msgTokens = tokenCounter.countMessages(nonSysMessages as unknown as Message[]);
            const toolTokens = contextBuilder.build({
              systemPrompt: null,
              messages: [],
              toolDefs,
            }).estimatedTokens;
            const totalTokens = contextBuilder.build({
              systemPrompt: null,
              messages: messageHistory as unknown as Message[],
              toolDefs,
            }).estimatedTokens;
            const maxTokens = tokenBudget.maxTokens;
            const pct = Math.min(100, Math.round((totalTokens / maxTokens) * 100));
            const remaining = Math.max(0, maxTokens - totalTokens);
            const filled = Math.min(24, Math.max(0, Math.round((pct / 100) * 24)));
            const bar = "█".repeat(filled) + "░".repeat(24 - filled);
            console.log(theme.bold("Context Budget"));
            console.log(`  [${bar}] ${pct}% (${totalTokens} / ${maxTokens} tokens, ${remaining} remaining)`);
            console.log(theme.dim(`  System:   ${sysTokens} tokens`));
            console.log(theme.dim(`  Messages: ${msgTokens} tokens (${nonSysCount} message(s))`));
            console.log(theme.dim(`  Tools:    ${toolTokens} tokens (${toolDefs.length} tool(s))`));
            hr(); reprompt(); return;
          }

          case "/diff": {
            const rawArgs = parts.slice(1);
            const staged = rawArgs.includes("--staged") || rawArgs.includes("--cached");
            const fileArg = rawArgs.find((a) => !a.startsWith("--"));
            const gitArgs = ["diff"];
            if (staged) gitArgs.push("--cached");
            try {
              if (fileArg) {
                const resolved = workspaceGuard.validate(fileArg);
                const rel = relative(workspaceRoot, resolved) || ".";
                gitArgs.push("--", rel);
              }
              const { stdout } = await execFileAsync("git", gitArgs, {
                cwd: workspaceRoot,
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
              emit(renderErrorCard(`Diff failed: ${err instanceof Error ? err.message : String(err)}`, theme));
            }
            hr(); reprompt(); return;
          }

          case "/tasks": {
            console.log(taskStore.format());
            hr(); reprompt(); return;
          }

          case "/sessions": {
            const entries = sessionStore.list({ limit: 20 });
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
            hr(); reprompt(); return;
          }

          case "/resume": {
            const targetId = parts[1];
            if (!targetId) {
              console.log("Usage: /resume <session-id>");
            } else {
              let loaded: SavedSession | null = null;
              let loadFailed = false;
              try {
                loaded = sessionStore.load(targetId);
              } catch (err) {
                loadFailed = true;
                emit(renderErrorCard(`Resume failed: ${err instanceof Error ? err.message : String(err)}`, theme));
              }
              if (!loadFailed && !loaded) {
                console.log(theme.dim(`Session "${targetId}" not found.`));
              } else if (loaded) {
                activeSessionId = loaded.id;
                activeSessionCreatedAt = loaded.createdAt;
                turnCount = loaded.turnCount;
                tokenBudget.reset();
                taskStore.replace([]);
                seenRuleSources.clear();
                lastCollapsedToolOutput = null;
                messageHistory = loaded.messages.length > 0
                  ? (SYSTEM_MESSAGE && loaded.messages[0]?.role !== "system"
                      ? [{ ...SYSTEM_MESSAGE }, ...loaded.messages]
                      : [...loaded.messages])
                  : (SYSTEM_MESSAGE ? [{ ...SYSTEM_MESSAGE }] : []);
                updateContextPct();
                console.log(theme.dim(`Resumed session ${loaded.id} (${loaded.turnCount} turn(s)).`));
              }
            }
            hr(); reprompt(); return;
          }

          case "/export": {
            const firstUser = messageHistory.find((m) => m.role === "user");
            const snapshot: SavedSession = {
              id: activeSessionId,
              title: firstUser?.content
                ? firstUser.content.replace(/\s+/g, " ").trim().slice(0, 60)
                : activeSessionId,
              workspaceRoot,
              provider: providerKind,
              model: modelName,
              createdAt: activeSessionCreatedAt,
              updatedAt: new Date().toISOString(),
              turnCount,
              costUsd: usageTracker.getSessionCost().total_cost,
              messages: messageHistory,
            };
            const targetPath = parts[1];
            if (!targetPath) {
              console.log(sessionStore.formatMarkdown(snapshot));
            } else {
              try {
                const resolved = workspaceGuard.validate(targetPath);
                mkdirSync(dirname(resolved), { recursive: true });
                const content = resolved.toLowerCase().endsWith(".json")
                  ? JSON.stringify(snapshot, null, 2) + "\n"
                  : sessionStore.formatMarkdown(snapshot);
                writeFileSync(resolved, content, "utf-8");
                console.log(theme.dim(`Exported session to ${resolved}`));
              } catch (err) {
                emit(renderErrorCard(`Export failed: ${err instanceof Error ? err.message : String(err)}`, theme));
              }
            }
            hr(); reprompt(); return;
          }

          case "/init": {
            const force = parts.includes("--force");
            const res = scaffoldWorkspace(workspaceRoot, force);
            if (res.created.length > 0) {
              console.log(theme.dim(`Created:\n${res.created.map((p) => `  + ${p}`).join("\n")}`));
            }
            if (res.skipped.length > 0) {
              console.log(theme.dim(`Skipped (already exists; pass --force to overwrite):\n${res.skipped.map((p) => `  = ${p}`).join("\n")}`));
            }
            hr(); reprompt(); return;
          }

          case "/theme": {
            const preset = parts[1];
            if (!preset) {
              console.log(theme.dim(`Theme: ${getActiveThemeName()} (options: ${VALID_THEME_PRESETS.join(", ")})`));
            } else if (isThemePreset(preset)) {
              const applied = setActiveTheme(preset);
              console.log(theme.dim(`Theme switched to: ${applied}`));
            } else {
              console.log(`Usage: /theme [${VALID_THEME_PRESETS.join("|")}]`);
            }
            hr(); reprompt(); return;
          }

          case "/compact": {
            const strat = parts[1];
            if (strat && strat !== "truncate" && strat !== "summarize") {
              console.log("Usage: /compact [truncate|summarize]");
            } else {
              await runManualCompaction(strat as CompactionStrategy | undefined);
            }
            hr(); reprompt(); return;
          }

          case "/expand": {
            if (!lastCollapsedToolOutput) {
              console.log(theme.dim("No collapsed tool output available."));
            } else {
              console.log(theme.bold(`── Full output: ${lastCollapsedToolOutput.toolName} ──`));
              console.log(sanitize(lastCollapsedToolOutput.output));
            }
            hr(); reprompt(); return;
          }

          case "/mode": {
            const strategy = parts[1];
            if (strategy === "interactive") {
              config.nonInteractive = undefined;
              permissionPolicy = undefined;
              syncApprovalMode();
              paintStatusBar();
              console.log(theme.dim("Permission mode: interactive"));
            } else if (strategy === "auto-approve" || strategy === "auto-deny" || strategy === "risk-threshold") {
              config.nonInteractive = strategy;
              permissionPolicy = { strategy, riskThreshold: config.riskThreshold ?? RiskLevel.MEDIUM };
              syncApprovalMode();
              paintStatusBar();
              console.log(theme.dim(`Permission mode: ${strategy}`));
            } else {
              console.log("Usage: /mode <interactive|auto-approve|auto-deny|risk-threshold>");
            }
            hr(); reprompt(); return;
          }

          case "/rewind": {
            if (parts[1] && parts[2]) {
              await handleRewindAction(parts[1], parts[2]);
              hr(); reprompt(); return;
            }
            const checkpoints = checkpointMgr.list();
            if (checkpoints.length === 0) {
              console.log(theme.dim("No checkpoints available."));
              hr(); reprompt(); return;
            }
            const W = 60;
            console.log(theme.accent(`╭─ Rewind ${"─".repeat(W - 11)}╮`));
            for (let i = checkpoints.length - 1; i >= 0; i--) {
              const cp = checkpoints[i]!;
              const marker = i === checkpoints.length - 1 ? ">" : " ";
              const id = cp.id.padEnd(10);
              const desc = cp.description.length > 30 ? cp.description.slice(0, 29) + "…" : cp.description.padEnd(30);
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
            hr(); reprompt(); return;
          }

          case "/checkpoint": {
            const subcmd = parts[1];
            if (subcmd === "list" || !subcmd) {
              const checkpoints = checkpointMgr.list();
              if (checkpoints.length === 0) {
                console.log(theme.dim("No checkpoints."));
              } else {
                console.log(theme.bold(`Checkpoints (${checkpoints.length}):`));
                for (const cp of checkpoints) {
                  const time = new Date(cp.timestamp).toLocaleTimeString();
                  console.log(`  ${theme.bold(cp.id)} [${cp.type}] ${cp.description} ${theme.dim(time)} (${cp.fileCount} files)`);
                }
              }
            } else if (subcmd === "restore" && parts[2]) {
              await handleRewindAction(parts[2], parts[3] ?? "code+conversation");
            } else if (subcmd === "git") {
              const gitAction = (parts[2] ?? "stash") as "stash" | "commit";
              if (gitAction !== "stash" && gitAction !== "commit") {
                console.log("Usage: /checkpoint git [stash|commit] [message]");
              } else {
                const msg = parts.slice(3).join(" ").trim() || undefined;
                const gitRes = await checkpointMgr.gitCheckpoint(gitAction, msg);
                if (gitRes.success) {
                  console.log(theme.dim(`Git checkpoint (${gitAction}): ${gitRes.output || "ok"}`));
                } else {
                  emit(renderErrorCard(`Git checkpoint failed: ${gitRes.output}`, theme));
                }
              }
            } else if (subcmd === "clean") {
              const removed = checkpointMgr.clean();
              await journal.append({
                type: "checkpoint:clean",
                runId,
                removed,
                timestamp: Date.now(),
              });
              console.log(theme.dim(`Cleaned ${removed} expired checkpoint(s).`));
            } else {
              console.log("Usage: /checkpoint [list|restore <id> [action]|git [stash|commit] [msg]|clean]");
            }
            hr(); reprompt(); return;
          }
        }

        // Just "/" — activate interactive menu
        if (trimmed === "/") {
          activateMenu();
          reprompt(); return;
        }

        // Skill dispatch — handles /help, /tools, /clear, /exit, /plugins, /hooks, /usage, /memory, and user skills
        const parsed = parseSkillInput(trimmed);
        const result = await skillRegistry.execute(parsed.name, parsed.input, makeSkillContext());
        if (result) console.log(result);
        if (replClosing) {
          rl.close();
          return;
        }
        hr(); reprompt(); return;
      }

      // ── Quick shell escape (!command) ────────────────────────────────────
      if (trimmed.startsWith("!")) {
        const shellCmd = trimmed.slice(1).trim();
        if (!shellCmd) {
          console.log("Usage: !<command>");
        } else if (config.noBash) {
          console.log(theme.dim("Shell escape (!) is disabled when --no-bash is active."));
        } else {
          try {
            const rawOut = await shellEscapeTool.execute({ command: shellCmd });
            if (rawOut.startsWith("Error:")) {
              emit(renderErrorCard(rawOut, theme));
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
                  emit(renderSystemNotice(w, theme));
                }
              }
              if (parsed.stdout) process.stdout.write(sanitize(parsed.stdout) + (parsed.stdout.endsWith("\n") ? "" : "\n"));
              if (parsed.stderr) console.log(theme.warning(sanitize(parsed.stderr).trimEnd()));
              if (parsed.timedOut) {
                emit(renderSystemNotice("Command timed out.", theme));
              } else if (typeof parsed.exitCode === "number" && parsed.exitCode !== 0) {
                console.log(theme.dim(`(exit code ${parsed.exitCode})`));
              }
            }
          } catch (err) {
            emit(renderErrorCard(`Shell command failed: ${err instanceof Error ? err.message : String(err)}`, theme));
          }
        }
        hr(); reprompt(); return;
      }

      // ── Agent turn ───────────────────────────────────────────────────
      if (sm.state !== "idle") {
        sm.enqueue(trimmed);
        emit(theme.dim("⏳ Queued — waiting for current turn to finish"));
        return;
      }

      // Expand @file / @dir mentions within workspace boundaries
      const mentionRes = expandFileMentions(trimmed, workspaceGuard);
      for (const att of mentionRes.attachments) {
        emit(renderSystemNotice(`Attached ${att.path} (${att.lines} lines)`, theme));
      }
      for (const w of mentionRes.warnings) {
        emit(renderSystemNotice(w, theme));
      }

      // Execute user:prompt hook before starting the turn
      let promptToSend = mentionRes.expandedPrompt;
      try {
        const promptHook = await hookRuntime.execute("user:prompt", { prompt: trimmed });
        if (promptHook) {
          for (const hrRes of promptHook.results) {
            telemetry.recordHookExecute("user:prompt", hrRes.durationMs);
            if (hrRes.error) {
              await journal.append({
                type: "hook:error",
                runId,
                turnIndex: turnCount + 1,
                hookEvent: "user:prompt",
                error: hrRes.error,
                durationMs: hrRes.durationMs,
                timestamp: Date.now(),
              });
            } else {
              await journal.append({
                type: "hook:execute",
                runId,
                turnIndex: turnCount + 1,
                hookEvent: "user:prompt",
                status: hrRes.timedOut ? "timeout" : "success",
                durationMs: hrRes.durationMs,
                timestamp: Date.now(),
              });
            }
          }
          if (promptHook.decision === "deny") {
            await journal.append({
              type: "hook:deny",
              runId,
              turnIndex: turnCount + 1,
              hookEvent: "user:prompt",
              reason: promptHook.reason ?? "Denied by user:prompt hook",
              timestamp: Date.now(),
            });
            emit(renderErrorCard(`Prompt blocked by hook: ${promptHook.reason ?? "denied"}`, theme));
            hr(); reprompt(); return;
          }
          if (promptHook.systemMessages.length > 0) {
            promptToSend = `${promptToSend}\n\n[Hook context]\n${promptHook.systemMessages.join("\n")}`;
          }
        }
      } catch {
        // Non-fatal
      }

      turnCount++;
      sm.send("sending");

      const promptCp = checkpointMgr.createFromPrompt(trimmed, messageHistory.length);
      if (promptCp) {
        await journal.append({
          type: "checkpoint:create",
          runId,
          checkpointId: promptCp.id,
          checkpointType: "prompt",
          files: [],
          conversationIndex: messageHistory.length,
          timestamp: Date.now(),
        });
      }

      lastInnerTurnRestarted = 0;
      resetInnerTurnStreamState();
      streamingBus?.resetStats();

      const turnController = new AbortController();
      activeTurnController = turnController;

      statusState.turnStart = Date.now();
      statusState.durationMs = 0;
      paintStatusBar();

      const verb = SPIN_VERBS[(turnCount - 1) % SPIN_VERBS.length]!;
      const spinner = new Spinner(verb);
      activeSpinner = spinner;
      spinner.start();

      const runTurn = async (): Promise<void> => {
        try {
          sm.send("running");
          const retryCount = config.retries ?? 2;
          const retryPolicy =
            providerKind !== "scripted" && retryCount > 0
              ? { ...DEFAULT_RETRY_POLICY, maxAttempts: retryCount + 1 }
              : undefined;
          const loop = new AgentLoop(config.provider, toolRuntime, journal, {
            maxTurns: config.maxTurns ?? 10,
            signal: turnController.signal,
            tokenBudget,
            budgetMode,
            maxCompactionsPerRun: 5,
            contextBuilder,
            compaction,
            hookRuntime,
            streamingBus,
            parallelReadOnlyTools: !config.noParallelTools,
            ...(retryPolicy ? { retryPolicy } : {}),
            resolveUsageMeta: (usage) => {
              const deltaCost = usageTracker.recordTokens({
                input_tokens: usage.inputTokens,
                cached_tokens: usage.cachedTokens ?? 0,
                output_tokens: usage.outputTokens,
                reasoning_tokens: usage.reasoningTokens ?? 0,
              });
              statusState.cost = usageTracker.getSessionCost().total_cost;
              return {
                provider: providerKind,
                model: modelName,
                costUsd: deltaCost.total_cost,
              };
            },
            onProviderResponse: ({ message, durationMs }) => {
              const usage = message.role === "assistant" ? message.usage : undefined;
              telemetry.recordApiRequest(durationMs, usage?.inputTokens, usage?.outputTokens, modelName);
              if (usage && !config.noBudget) {
                const budgetCheck = usageTracker.checkBudget();
                if (!budgetCheck.ok) {
                  emit(renderErrorCard(`Budget exceeded: ${budgetCheck.message}`, theme));
                  if (!turnController.signal.aborted) {
                    if (sm.canSend("cancelling")) sm.send("cancelling");
                    turnController.abort();
                  }
                } else if (budgetCheck.warning) {
                  emit(renderSystemNotice(`Budget warning: ${budgetCheck.message}`, theme));
                }
              }
            },
            onToolStart: ({ toolName, args, toolCallId }) => {
              const { spanId } = telemetry.traces.startSpan(`tool:${toolName}`, undefined, undefined, {
                toolName,
                toolCallId,
              });
              activeToolSpans.set(toolCallId, spanId);

              const rawFilePath = typeof args.filePath === "string" ? args.filePath : "";
              if (
                (toolName === "write" ||
                  toolName === "edit" ||
                  toolName === "multi_edit" ||
                  toolName === "delete_file") &&
                rawFilePath
              ) {
                let resolvedTarget: string | null = null;
                try {
                  resolvedTarget = workspaceGuard.validate(rawFilePath);
                } catch {
                  resolvedTarget = null;
                }
                if (resolvedTarget) {
                  const snap = checkpointMgr.snapshotFile(resolvedTarget);
                  if (snap) preEditSnapshots.set(toolCallId, snap);
                }
              }
              if (
                memoryStore &&
                rawFilePath &&
                (toolName === "read" || toolName === "edit" || toolName === "multi_edit" || toolName === "write")
              ) {
                const matchedRules = memoryStore.getRulesForFile(rawFilePath);
                for (const rule of matchedRules) {
                  if (!seenRuleSources.has(rule.source)) {
                    seenRuleSources.add(rule.source);
                    emit(renderSystemNotice(`Loaded rule: ${rule.description || rule.source}`, theme));
                  }
                }
              }
            },
            onToolComplete: async ({ toolName, args, output, durationMs, isError, toolCallId }) => {
              const spanId = activeToolSpans.get(toolCallId);
              if (spanId) {
                activeToolSpans.delete(toolCallId);
                telemetry.traces.endSpan(spanId, isError ? "error" : "ok", isError ? output.slice(0, 200) : undefined);
              }
              telemetry.recordToolCall(toolName, durationMs, isError);

              if (!isBinary(Buffer.from(output)) && collapseOutput(output).collapsed) {
                lastCollapsedToolOutput = { toolName, output };
              }

              const snap = preEditSnapshots.get(toolCallId);
              preEditSnapshots.delete(toolCallId);
              if (
                (toolName === "write" ||
                  toolName === "edit" ||
                  toolName === "multi_edit" ||
                  toolName === "delete_file") &&
                !isError &&
                snap
              ) {
                const desc = typeof args.filePath === "string" ? args.filePath : "file edit";
                const cp = checkpointMgr.createFromFileEdit([snap.path], messageHistory.length, desc, [snap]);
                if (cp) {
                  await journal.append({
                    type: "checkpoint:create",
                    runId,
                    checkpointId: cp.id,
                    checkpointType: "file_edit",
                    files: [snap.path],
                    conversationIndex: messageHistory.length,
                    timestamp: Date.now(),
                  });
                }
                if (
                  (toolName === "edit" || toolName === "multi_edit" || toolName === "write") &&
                  snap.encoding !== "base64" &&
                  existsSync(snap.path)
                ) {
                  try {
                    const buf = readFileSync(snap.path);
                    if (!isBinary(buf)) {
                      const oldText = snap.existed === false ? "" : snap.content;
                      const diffText = computeUnifiedDiff(oldText, buf.toString("utf-8"), desc);
                      if (diffText) {
                        emit(renderUnifiedDiff(diffText, theme, 25));
                      }
                    }
                  } catch {
                    // Non-fatal diff preview error
                  }
                }
              }
            },
          });

          const result = await loop.run(`${runId}-t${turnCount}`, promptToSend, messageHistory);
          spinner.stop();
          activeSpinner = null;
          flushStreamLineBreak();
          if (sm.canSend("completed")) sm.send("completed");

          if (result.cancelled) {
            emit(theme.dim(`(Turn cancelled: ${result.cancelled.reason})`));
          }

          const lastMessage = result.messages[result.messages.length - 1];
          if (lastMessage?.role === "assistant" && lastMessage.content) {
            if (streamedTextThisTurn) {
              const durationMs = Date.now() - statusState.turnStart;
              const stats = streamingBus?.stats;
              const textChars = stats?.textChars ?? stats?.textTokens ?? 0;
              const thinkPart = stats && stats.thinkingChars > 0 ? `, ${stats.thinkingChars} thinking chars` : "";
              const statsLine = stats
                ? theme.dim(`  ↳ ${textChars} chars${thinkPart}, ${stats.toolCallDeltaCount} tool deltas, ${(durationMs / 1000).toFixed(1)}s`)
                : theme.dim(`  ↳ ${(durationMs / 1000).toFixed(1)}s`);
              console.log(statsLine);
            } else {
              const durationMs = Date.now() - statusState.turnStart;
              console.log("\n" + renderAssistantCard(lastMessage.content, durationMs, pickVerb(turnCount - 1), theme));
            }

            if (memoryStore && !config.noAutoMemory && !result.cancelled) {
              const trigger = detectAutoMemoryTriggers(trimmed, lastMessage.content);
              if (trigger) {
                memoryStore.writeAutoMemory(
                  createAutoMemoryWrite(trigger, trimmed, lastMessage.content.slice(0, 200)),
                );
                await journal.append({
                  type: "memory:write",
                  runId,
                  memoryType: "auto",
                  trigger,
                  timestamp: Date.now(),
                });
              }
            }
          }

          if (result.truncated) {
            const limitLabel = config.getMaxTokens?.() ?? activeMaxTokens;
            if (result.exitCode !== 0) {
              emit(renderSystemNotice(
                `Hint: output hit max_tokens (${limitLabel ?? "default"}). Raise with /max-tokens <n>.`,
                theme,
              ));
            } else {
              emit(renderSystemNotice(
                `Output truncated (finish_reason=length, max_tokens=${limitLabel ?? "default"}). Use /max-tokens <n> to increase.`,
                theme,
              ));
            }
          }

          if (result.maxTurnsReached) {
            emit(renderSystemNotice(
              `Reached max turns (${config.maxTurns ?? 10}). Continue the conversation or raise --max-turns.`,
              theme,
            ));
          }

          messageHistory = result.messages;
          updateContextPct();
          saveCurrentSession();
          statusState.durationMs = Date.now() - statusState.turnStart;
          statusState.currentTool = null;
          statusState.thinkingChars = 0;
          statusState.turnStart = 0;
        } catch (err) {
          spinner.stop();
          activeSpinner = null;
          flushStreamLineBreak();
          if (sm.canSend("failed")) sm.send("failed");
          emit(renderErrorCard(err instanceof Error ? err.message : String(err), theme));
        } finally {
          activeTurnController = null;
          pendingCalls.clear();
          statusState.currentTool = null;
          statusState.thinkingChars = 0;
          for (const [, spanId] of activeToolSpans) {
            telemetry.traces.endSpan(spanId, "error", "turn ended");
          }
          activeToolSpans.clear();
          preEditSnapshots.clear();
          if (sm.state !== "idle" && sm.canSend("idle")) sm.send("idle");
        }
      };

      const turnPromise = runTurn();
      activeTurnPromise = turnPromise;
      await turnPromise;
      activeTurnPromise = null;

      if (replClosing) return;

      const queued = sm.dequeue();
      if (queued) {
        await processInput(queued);
      } else {
        reprompt();
      }
    };

    // ── Readline events ───────────────────────────────────────────────────
    const handleLine = (line: string): Promise<void> | null => {
      if (pendingApproval) {
        const resolver = pendingApproval.resolve;
        resolver(line);
        return null;
      }
      if (replClosing) return null;
      if (paste.pasting) { paste.pushInner(line); return null; }

      if (menuState.active) {
        const selected = menuState.entries[menuState.selected];
        deactivateMenu(false, true);
        if (selected && line.trim() === "/") {
          frame.close({ afterNewline: true });
          return processInput(selected.name).catch((err) => {
            console.error(`REPL error: ${(err as Error).message}`);
            if (!replClosing) { hr(); reprompt(); }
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
        if (!replClosing) { hr(); reprompt(); }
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
        activeSpinner?.stop();
        activeSpinner = null;
        frame.detach();
        stopStatusTimer();
        process.stdin.off("keypress", onKeypress);
        process.stdout.off("resize", redrawWelcome);
        process.off("SIGINT", onSigint);
        unsubscribeStreaming?.();
        if (isTTY) process.stdout.write(BRACKETED_PASTE_OFF);
        try {
          writeFileSync(HELM_HISTORY_FILE, historyLines.slice(-500).join("\n"), "utf-8");
        } catch { /* non-fatal */ }
        try {
          await hookRuntime.execute("session:end");
        } catch { /* non-fatal */ }
        try {
          saveCurrentSession();
        } catch { /* non-fatal */ }
        try {
          usageTracker.saveSession();
        } catch { /* non-fatal */ }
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
    activeSpinner?.stop();
    activeSpinner = null;
    if (frame) frame.detach();
    stopStatusTimer();
    if (isTTY) process.stdout.write(BRACKETED_PASTE_OFF);
    if (mcpConnected) await mcpRegistry.disconnect().catch(() => {});
    if (pluginsLoaded) await pluginLoader.destroyAll().catch(() => {});
    telemetry.endSession();
    telemetry.shutdown();
    await closeJournalSafely();
    throw err;
  }
}
