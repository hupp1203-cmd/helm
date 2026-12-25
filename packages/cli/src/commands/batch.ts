import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JsonlJournal,
  RiskLevel,
  TokenBudget,
  type Message,
  type PermissionPolicy,
  type NonInteractiveStrategy,
} from "@helm/core";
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
  type CompactionStrategy,
} from "@helm/runtime";
import {
  EXIT_PERMISSION_DENIED,
  EXIT_TIMEOUT,
  VALID_STRATEGIES,
  formatTime,
  isNonInteractiveStrategy,
  loadJson,
  loadScriptMessages,
  parseNonNegativeNumberFlag,
  parsePositiveIntFlag,
  parsePositiveNumberFlag,
  parseRiskLevelName,
  printHelp,
} from "../cli-config.js";
import type { PermRule, ToolDef } from "../repl-types.js";

const VALID_COMPACTION_STRATEGIES: CompactionStrategy[] = ["summarize", "truncate"];

export async function runBatchCommand(rawArgs: string[]): Promise<void> {
  const args = rawArgs[0] === "run" ? rawArgs.slice(1) : [...rawArgs];

  const positional: string[] = [];
  let timeoutMs: number | undefined;
  let toolTimeoutMs: number | undefined;
  let turnDelayMs = 0;
  let nonInteractive: NonInteractiveStrategy | undefined;
  let riskThreshold: RiskLevel | undefined;
  let subagentEnabled = false;
  let subagentMaxDepth = 3;
  let subagentScriptPath: string | undefined;
  let compactionStrategy: CompactionStrategy | undefined;
  let compactionKeepTurns = 2;
  let tokenBudgetMax: number | undefined;

  for (const arg of args) {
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
      compactionKeepTurns = parsePositiveIntFlag(
        "--compaction-keep-turns",
        arg.slice("--compaction-keep-turns=".length),
      );
    } else if (arg.startsWith("--token-budget=")) {
      tokenBudgetMax = parsePositiveNumberFlag(
        "--token-budget",
        arg.slice("--token-budget=".length),
      );
    } else if (arg === "--subagent") {
      subagentEnabled = true;
    } else if (arg.startsWith("--subagent-script=")) {
      subagentScriptPath = arg.slice("--subagent-script=".length);
    } else if (arg.startsWith("--subagent-max-depth=")) {
      subagentMaxDepth = parsePositiveIntFlag(
        "--subagent-max-depth",
        arg.slice("--subagent-max-depth=".length),
      );
    } else if (arg.startsWith("--timeout=")) {
      timeoutMs = parsePositiveNumberFlag("--timeout", arg.slice("--timeout=".length));
    } else if (arg === "--timeout") {
      console.error("--timeout requires a value, e.g. --timeout=5000");
      process.exit(1);
    } else if (arg.startsWith("--tool-timeout=")) {
      toolTimeoutMs = parsePositiveIntFlag(
        "--tool-timeout",
        arg.slice("--tool-timeout=".length),
      );
    } else if (arg.startsWith("--turn-delay-ms=")) {
      turnDelayMs = parseNonNegativeNumberFlag(
        "--turn-delay-ms",
        arg.slice("--turn-delay-ms=".length),
      );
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
    console.error('Run "helm --help" for available flags.');
    process.exit(1);
  }

  const [toolsPath, scriptPath, permsPath] = positional as [string, string, string];
  const runId = positional[3] ?? `run-${Date.now()}`;

  // 1. Load permissions
  const permRules = loadJson<PermRule[]>(permsPath);
  const permissionRuntime = new PermissionRuntime();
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
  const toolRuntime = new ToolRuntime(permissionRuntime, permissionPolicy, {
    ...(toolTimeoutMs !== undefined ? { defaultTimeoutMs: toolTimeoutMs } : {}),
  });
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
      async execute(toolArgs: Record<string, unknown>) {
        // Simple echo for CLI demo — in production this is the real tool impl
        return JSON.stringify(Object.entries(toolArgs).map(([k, v]) => `${k}=${v}`));
      },
    });
  }

  // 4. Load script (reuses loadScriptMessages to preserve usage/finishReason/thinkingSignature)
  const messages = loadScriptMessages(scriptPath);

  const baseProvider = new ScriptedProvider(messages);
  const provider =
    turnDelayMs > 0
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
    subagentEnabled ? `subagent, maxDepth=${subagentMaxDepth}` : null,
  ]
    .filter(Boolean)
    .join(", ");
  console.log(`\n${"=".repeat(50)}`);
  console.log(`Helm CLI — runId: ${runId}`);
  console.log(
    `Tools: ${toolRuntime.getToolNames().length}, Script: ${messages.length}, Perms: ${permRules.length}` +
      (timeoutMs !== undefined ? `, Timeout: ${timeoutMs}ms` : "") +
      (toolTimeoutMs !== undefined ? `, ToolTimeout: ${toolTimeoutMs}ms` : "") +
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
      const subagentProvider = subagentScriptPath
        ? new ScriptedProvider(loadScriptMessages(subagentScriptPath))
        : new ScriptedProvider([]);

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
  if (result.cancelled?.reason === "timeout") {
    process.exit(EXIT_TIMEOUT);
  }
  if (result.exitCode !== 0) {
    process.exit(result.exitCode);
  }
  if (result.permissionDenied) {
    process.exit(EXIT_PERMISSION_DENIED);
  }
}
