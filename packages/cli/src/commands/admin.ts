import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { MemoryStore } from "@helm/memory";
import type { ProbeProviderResult } from "@helm/provider-deepseek";
import {
  VALID_PRESET_KINDS,
  getHelmVersion,
  isPlainObject,
  isPresetKind,
  loadSettings,
  parseNonNegativeIntFlag,
  parsePositiveIntFlag,
  parsePositiveNumberFlag,
} from "../cli-config.js";
import { SessionStore } from "../session-store.js";
import { scaffoldWorkspace } from "../init.js";
import type { PresetProviderKind } from "../repl-types.js";

export function runSessionsCommand(args: string[]): void {
  let subcmd: string | undefined;
  const positionalRest: string[] = [];
  let sessionsDir: string | undefined;
  let workspaceRoot: string | undefined;
  let asJson = false;
  let exportFormat: "md" | "json" = "md";
  let keep: number | undefined;
  let olderThanDays: number | undefined;

  const usage =
    "Usage: helm sessions [list|show <id>|delete <id>|export <id> [--format=md|json]|search <query>|prune [--keep=<n>] [--older-than=<days>]] [--sessions-dir=<dir>] [--workspace=<dir>] [--json]";

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      console.log(usage);
      return;
    } else if (arg === "--json") {
      asJson = true;
    } else if (arg.startsWith("--sessions-dir=")) {
      sessionsDir = arg.slice("--sessions-dir=".length);
    } else if (arg.startsWith("--workspace=")) {
      workspaceRoot = arg.slice("--workspace=".length);
    } else if (arg.startsWith("--keep=")) {
      keep = parseNonNegativeIntFlag("--keep", arg.slice("--keep=".length));
    } else if (arg.startsWith("--older-than=")) {
      olderThanDays = parsePositiveNumberFlag("--older-than", arg.slice("--older-than=".length));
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
    } else {
      positionalRest.push(arg);
    }
  }

  const store = new SessionStore(sessionsDir);
  const action = subcmd ?? "list";

  if (action === "list") {
    if (positionalRest.length > 0) {
      console.error(`Unexpected argument for sessions list: ${positionalRest[0]}`);
      process.exit(1);
    }
    const entries = store.list({ workspaceRoot });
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

  if (action === "search") {
    const query = positionalRest.join(" ").trim();
    if (!query) {
      console.error("Usage: helm sessions search <query> [--sessions-dir=<dir>] [--json]");
      process.exit(1);
    }
    const entries = store.search(query, { workspaceRoot });
    if (asJson) {
      console.log(JSON.stringify(entries, null, 2));
      return;
    }
    if (entries.length === 0) {
      console.log(`No sessions matching "${query}".`);
      return;
    }
    console.log(`Matching sessions (${entries.length}):`);
    for (const e of entries) {
      console.log(
        `  ${e.id}  ${e.turnCount} turn(s)  $${e.costUsd.toFixed(6)}  ${e.title}  (${e.updatedAt})`,
      );
    }
    return;
  }

  if (action === "prune") {
    if (positionalRest.length > 0) {
      console.error(`Unexpected argument for sessions prune: ${positionalRest[0]}`);
      process.exit(1);
    }
    if (keep === undefined && olderThanDays === undefined) {
      console.error("Usage: helm sessions prune [--keep=<n>] [--older-than=<days>]");
      process.exit(1);
    }
    const result = store.prune({ keep, olderThanDays, workspaceRoot });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(
      `Pruned ${result.removed.length} session(s); ${result.kept} session(s) remaining.`,
    );
    return;
  }

  if (positionalRest.length > 1) {
    console.error(`Unexpected argument for sessions: ${positionalRest[1]}`);
    process.exit(1);
  }
  const targetId = positionalRest[0];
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

export async function runDoctorCommand(args: string[]): Promise<void> {
  let asJson = false;
  let workspaceRoot = process.cwd();
  let sessionsDir: string | undefined;
  let doProbe = false;
  let probeProviderFlag: PresetProviderKind | undefined;
  let probeModel: string | undefined;
  let probeBaseUrl: string | undefined;
  let probeApiKey: string | undefined;
  let probeTimeoutMs: number | undefined;

  const usage =
    "Usage: helm doctor [--json] [--workspace=<dir>] [--sessions-dir=<dir>] [--probe] [--provider=<kind>] [--model=<id>] [--base-url=<url>] [--api-key=<key>] [--timeout=<ms>]";

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      console.log(usage);
      return;
    } else if (arg === "--json") {
      asJson = true;
    } else if (arg === "--probe") {
      doProbe = true;
    } else if (arg.startsWith("--provider=")) {
      const p = arg.slice("--provider=".length).trim();
      if (!isPresetKind(p)) {
        console.error(
          `Invalid --provider: ${p}. Must be one of: ${VALID_PRESET_KINDS.join(", ")}.`,
        );
        process.exit(1);
      }
      probeProviderFlag = p;
    } else if (arg.startsWith("--model=")) {
      probeModel = arg.slice("--model=".length);
    } else if (arg.startsWith("--base-url=")) {
      const val = arg.slice("--base-url=".length).trim();
      if (!val) {
        console.error("Invalid --base-url: value cannot be empty.");
        process.exit(1);
      }
      probeBaseUrl = val;
    } else if (arg.startsWith("--api-key=")) {
      probeApiKey = arg.slice("--api-key=".length);
    } else if (arg.startsWith("--timeout=")) {
      probeTimeoutMs = parsePositiveIntFlag("--timeout", arg.slice("--timeout=".length));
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

  const { settings, path: settingsPath } = loadSettings(resolvedWs);

  const cloudbaseHasKey = Boolean(process.env.CLOUDBASE_API_KEY);
  const cloudbaseHasBaseUrl = Boolean(process.env.CLOUDBASE_BASE_URL || process.env.CLOUDBASE_ENV_ID);
  const customHasBaseUrl = Boolean(process.env.HELM_BASE_URL || process.env.OPENAI_BASE_URL);
  const customHasApiKey = Boolean(process.env.HELM_API_KEY || process.env.OPENAI_API_KEY);

  const providers = {
    deepseek: { env: "DEEPSEEK_API_KEY", configured: Boolean(process.env.DEEPSEEK_API_KEY) },
    openai: { env: "OPENAI_API_KEY", configured: Boolean(process.env.OPENAI_API_KEY) },
    anthropic: { env: "ANTHROPIC_API_KEY", configured: Boolean(process.env.ANTHROPIC_API_KEY) },
    openrouter: { env: "OPENROUTER_API_KEY", configured: Boolean(process.env.OPENROUTER_API_KEY) },
    groq: { env: "GROQ_API_KEY", configured: Boolean(process.env.GROQ_API_KEY) },
    gemini: {
      env: "GEMINI_API_KEY | GOOGLE_API_KEY",
      configured: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY),
    },
    cloudbase: {
      env: "CLOUDBASE_API_KEY",
      baseUrlEnv: "CLOUDBASE_BASE_URL | CLOUDBASE_ENV_ID",
      hasApiKey: cloudbaseHasKey,
      hasBaseUrl: cloudbaseHasBaseUrl,
      configured: cloudbaseHasKey && cloudbaseHasBaseUrl,
    },
    "cloudbase-anthropic": {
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

  let probeResult: ProbeProviderResult | undefined;
  if (doProbe) {
    const inferredPreset: PresetProviderKind =
      probeProviderFlag ??
      (settings.provider && isPresetKind(settings.provider)
        ? settings.provider
        : (["anthropic", "cloudbase-anthropic", "cloudbase", "deepseek", "openai", "gemini", "openrouter", "groq", "custom"] as const).find(
            (k) => providers[k].configured,
          ) ?? "ollama");

    const { probeProvider } = await import("@helm/provider-deepseek");
    probeResult = await probeProvider({
      provider: inferredPreset,
      model: probeModel ?? settings.model,
      baseURL: probeBaseUrl ?? settings.baseUrl,
      apiKey: probeApiKey ?? settings.apiKey,
      timeoutMs: probeTimeoutMs,
    });
  }

  const report = {
    version: getHelmVersion(),
    node: { version: nodeVersion, ok: nodeMajor >= 20 },
    git: { available: gitAvailable, version: gitVersion },
    workspace: { path: resolvedWs, exists: existsSync(resolvedWs) },
    settings: { path: settingsPath ?? null },
    providers,
    ...(probeResult ? { probe: probeResult } : {}),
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
    if (probeResult && !probeResult.ok) {
      process.exit(1);
    }
    return;
  }

  console.log(`Helm Doctor v${report.version}`);
  console.log(`  ${report.node.ok ? "✓" : "!"} Node.js:     ${report.node.version}`);
  console.log(`  ${report.git.available ? "✓" : "!"} Git:         ${report.git.version ?? "not found"}`);
  console.log(`  ${report.workspace.exists ? "✓" : "!"} Workspace:   ${report.workspace.path}`);
  console.log(`  ${report.settings.path ? "✓" : "○"} Settings:    ${report.settings.path ?? "(none)"}`);
  console.log("  Providers:");
  console.log(`    ${providers.deepseek.configured ? "✓" : "○"} deepseek            (${providers.deepseek.env}: ${providers.deepseek.configured ? "set" : "unset"})`);
  console.log(`    ${providers.openai.configured ? "✓" : "○"} openai              (${providers.openai.env}: ${providers.openai.configured ? "set" : "unset"})`);
  console.log(`    ${providers.anthropic.configured ? "✓" : "○"} anthropic           (${providers.anthropic.env}: ${providers.anthropic.configured ? "set" : "unset"})`);
  console.log(`    ${providers.openrouter.configured ? "✓" : "○"} openrouter          (${providers.openrouter.env}: ${providers.openrouter.configured ? "set" : "unset"})`);
  console.log(`    ${providers.groq.configured ? "✓" : "○"} groq                (${providers.groq.env}: ${providers.groq.configured ? "set" : "unset"})`);
  console.log(`    ${providers.gemini.configured ? "✓" : "○"} gemini              (${providers.gemini.env}: ${providers.gemini.configured ? "set" : "unset"})`);
  console.log(
    `    ${providers.cloudbase.configured ? "✓" : "○"} cloudbase           (CLOUDBASE_API_KEY: ${providers.cloudbase.hasApiKey ? "set" : "unset"}, CLOUDBASE_BASE_URL/CLOUDBASE_ENV_ID: ${providers.cloudbase.hasBaseUrl ? "set" : "unset"})`,
  );
  console.log(
    `    ${providers["cloudbase-anthropic"].configured ? "✓" : "○"} cloudbase-anthropic (CLOUDBASE_API_KEY: ${providers["cloudbase-anthropic"].hasApiKey ? "set" : "unset"}, CLOUDBASE_BASE_URL/CLOUDBASE_ENV_ID: ${providers["cloudbase-anthropic"].hasBaseUrl ? "set" : "unset"})`,
  );
  console.log(
    `    ${providers.custom.configured ? "✓" : "○"} custom              (HELM_BASE_URL: ${providers.custom.hasBaseUrl ? "set" : "unset"}, HELM_API_KEY: ${providers.custom.hasApiKey ? "set" : "unset"})`,
  );
  console.log(`    ○ ollama              (${providers.ollama.note})`);
  if (probeResult) {
    const modelDisp =
      probeResult.requestedModel && probeResult.requestedModel !== probeResult.model
        ? `${probeResult.model} (requested: ${probeResult.requestedModel})`
        : probeResult.model;
    const statusPart =
      probeResult.statusCode !== undefined ? `HTTP ${probeResult.statusCode}` : probeResult.errorCategory ?? "error";
    console.log(
      `  ${probeResult.ok ? "✓" : "✗"} Probe:       ${probeResult.provider} [${probeResult.protocol}] model=${modelDisp} ${statusPart} (${probeResult.latencyMs}ms)`,
    );
    if (probeResult.baseUrl) {
      console.log(`                 baseUrl=${probeResult.baseUrl}`);
    }
    if (!probeResult.ok) {
      if (probeResult.error) console.log(`                 error=${probeResult.error}`);
      if (probeResult.hint) console.log(`                 hint=${probeResult.hint}`);
    }
  }
  console.log(`  ${report.hooks.path ? "✓" : "○"} Hooks:       ${report.hooks.path ? `${report.hooks.rules} rule(s) (${report.hooks.path})` : "(none)"}`);
  const memTotal = memorySummary.instructions + memorySummary.auto + memorySummary.rules;
  console.log(`  ${memTotal > 0 ? "✓" : "○"} Memory:      ${memTotal} entry/ies`);
  console.log(`  ${pluginsCount > 0 ? "✓" : "○"} Plugins:     ${pluginsCount} installed`);
  console.log(`  ○ Sessions:    ${sessionsCount} saved (${sessionStore.dir})`);
  console.log(`  ○ Checkpoints: ${checkpointCount} entry/ies (${checkpointDir})`);
  console.log(`  ○ Terminal:    TTY=${report.terminal.isTTY} color=${colorLevel}`);

  if (probeResult && !probeResult.ok) {
    process.exit(1);
  }
}

export function runInitCommand(args: string[]): void {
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

export async function runPluginCommand(args: string[]): Promise<void> {
  const { installPlugin, uninstallPlugin, listInstalledPlugins } = await import("@helm/plugin");
  const subcommand = args[0];
  if (subcommand === "add" && args[1]) {
    const npmPackage = args[1];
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
  } else if (subcommand === "remove" && args[1]) {
    const target = args[1];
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
}
