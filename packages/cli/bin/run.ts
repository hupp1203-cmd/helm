#!/usr/bin/env node
import { StreamingBus } from "@helm/core";
import {
  extractWorkspaceArg,
  getHelmVersion,
  loadSettings,
  printHelp,
} from "../src/cli-config.js";
import { buildProvider } from "../src/provider-factory.js";
import { parseReplArgs } from "../src/repl-args.js";
import { runAskMode } from "../src/commands/ask.js";
import { runBatchCommand } from "../src/commands/batch.js";
import { runEvalCommand, runReplayCommand } from "../src/commands/inspect.js";
import {
  runDoctorCommand,
  runInitCommand,
  runPluginCommand,
  runSessionsCommand,
} from "../src/commands/admin.js";

async function main(): Promise<void> {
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

  // Subcommands
  if (rawArgs[0] === "plugin") {
    await runPluginCommand(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === "replay") {
    await runReplayCommand(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === "eval") {
    await runEvalCommand(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === "sessions") {
    runSessionsCommand(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === "doctor") {
    await runDoctorCommand(rawArgs.slice(1));
    return;
  }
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

    const streamingBus = new StreamingBus();
    let replFallbackListener:
      | ((info: { from: string; to: string; reason: string }) => void)
      | undefined;
    const built = await buildProvider({
      providerKind: parsed.providerKind,
      model: parsed.model,
      apiKey: parsed.apiKey,
      baseUrl: parsed.baseUrl,
      maxTokens: parsed.maxTokens,
      promptCaching: parsed.promptCaching,
      reasoningEffort: parsed.reasoningEffort,
      stream: parsed.stream,
      fallbackProvider: parsed.fallbackProvider,
      fallbackModel: parsed.fallbackModel,
      onFallback: (info) => {
        if (replFallbackListener) {
          replFallbackListener(info);
        } else {
          console.error(`⚠ Provider fallback: ${info.from} → ${info.to} (${info.reason})`);
        }
      },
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
      promptCaching: built.promptCaching ?? parsed.promptCaching,
      getPromptCaching: built.getPromptCaching,
      getMaxTokens: built.getMaxTokens,
      onSetMaxTokens: built.onSetMaxTokens,
      onSwitchModel: built.onSwitchModel,
      getModelInfo: built.getModelInfo,
      getActiveProviderMeta: built.getActiveProviderMeta,
      setOnFallback: (listener) => { replFallbackListener = listener; },
      budgetMode: parsed.budgetMode,
      showThinking: parsed.showThinking,
      noToolStream: parsed.noToolStream,
      stream: parsed.stream,
      reasoningEffort: parsed.reasoningEffort,
      toolTimeoutMs: parsed.toolTimeoutMs,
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
      subagentTimeoutMs: parsed.subagentTimeoutMs,
      subagentMaxCostUsd: parsed.subagentMaxCostUsd,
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

  await runBatchCommand(rawArgs);
}

main().catch((err) => {
  console.error("FATAL:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
