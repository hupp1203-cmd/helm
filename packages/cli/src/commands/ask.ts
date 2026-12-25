import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  JsonlJournal,
  RiskLevel,
  TokenBudget,
  StreamingBus,
  type PermissionPolicy,
  type NonInteractiveStrategy,
} from "@helm/core";
import {
  AgentLoop,
  BackgroundTaskManager,
  ToolRuntime,
  PermissionRuntime,
  CharTokenCounter,
  ContextBuilder,
  SubagentRuntime,
  WorkspaceGuard,
  DEFAULT_RETRY_POLICY,
  createSubagentTool,
  registerBackgroundTools,
  registerFileTools,
  registerBashTool,
  registerGitTools,
  registerTaskTools,
  registerWebFetchTool,
  type MessageRecord,
} from "@helm/runtime";
import type { ResponseFormatOption } from "@helm/provider-deepseek";
import { UsageTracker } from "@helm/usage";
import { PromptBuilder } from "@helm/prompt";
import {
  EXIT_PERMISSION_DENIED,
  EXIT_TIMEOUT,
  READ_ONLY_BUILTINS,
  VALID_PRESET_KINDS,
  VALID_PROVIDER_KINDS,
  VALID_REASONING_EFFORTS,
  isBudgetMode,
  isNonInteractiveStrategy,
  isPlainObject,
  isPresetKind,
  isProviderKind,
  isReasoningEffort,
  loadJson,
  parseNonNegativeIntFlag,
  parsePositiveIntFlag,
  parsePositiveNumberFlag,
  parseRiskLevelName,
  printHelp,
  readStdin,
  type HelmSettings,
} from "../cli-config.js";
import { buildProvider } from "../provider-factory.js";
import { SessionStore } from "../session-store.js";
import { expandFileMentions } from "../mentions.js";
import type {
  BudgetMode,
  PermRule,
  PresetProviderKind,
  ReasoningEffort,
  ReplProviderKind,
  ToolDef,
} from "../repl-types.js";

function sanitizeSchemaName(filePath: string): string {
  const base = basename(filePath).replace(/\.[^.]+$/, "");
  const cleaned = base.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return cleaned || "output_schema";
}

export async function runAskMode(rawArgs: string[], base: HelmSettings): Promise<void> {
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
  let responseFormatFlag: "text" | "json" | undefined;
  let schemaPath: string | undefined;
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
    } else if (arg.startsWith("--response-format=")) {
      const rf = arg.slice("--response-format=".length).trim().toLowerCase();
      if (rf !== "text" && rf !== "json") {
        console.error(`Invalid --response-format: ${rf}. Must be text or json.`);
        process.exit(1);
      }
      responseFormatFlag = rf;
    } else if (arg.startsWith("--schema=")) {
      const p = arg.slice("--schema=".length).trim();
      if (!p) {
        console.error("Invalid --schema: path cannot be empty.");
        process.exit(1);
      }
      schemaPath = p;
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
    } else if (arg === "--prompt-cache") {
      promptCaching = true;
    } else if (arg === "--no-prompt-cache") {
      promptCaching = false;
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
      maxTurns = parsePositiveIntFlag("--max-turns", arg.slice("--max-turns=".length));
    } else if (arg.startsWith("--timeout=")) {
      timeoutMs = parsePositiveNumberFlag("--timeout", arg.slice("--timeout=".length));
    } else if (arg.startsWith("--retries=")) {
      retries = parseNonNegativeIntFlag("--retries", arg.slice("--retries=".length));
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
  const activeSubagents = new Set<string>();
  let wroteThinking = false;
  let unsubscribeThinking: (() => void) | undefined;
  if (showThinking && outputFormat === "text") {
    unsubscribeThinking = streamingBus.on((ev) => {
      if (activeSubagents.size > 0) return;
      if (ev.type === "thinking_delta") {
        wroteThinking = true;
        process.stderr.write(ev.text);
      } else if (ev.type === "text_delta" && wroteThinking) {
        process.stderr.write("\n");
        wroteThinking = false;
      }
    });
  }

  let responseFormat: ResponseFormatOption | undefined;
  if (schemaPath) {
    let loadedSchema: unknown;
    try {
      loadedSchema = loadJson<unknown>(schemaPath);
    } catch (err) {
      console.error(
        `Failed to load --schema: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
    if (!isPlainObject(loadedSchema)) {
      console.error(`Invalid --schema: expected a JSON object in ${schemaPath}`);
      process.exit(1);
    }
    responseFormat = {
      type: "json_schema",
      name: sanitizeSchemaName(schemaPath),
      schema: loadedSchema,
      strict: true,
    };
  } else if (responseFormatFlag === "json") {
    responseFormat = { type: "json_object" };
  }

  const built = await buildProvider({
    providerKind,
    model,
    apiKey,
    baseUrl,
    maxTokens,
    promptCaching,
    responseFormat,
    reasoningEffort,
    stream,
    fallbackProvider,
    fallbackModel,
    onFallback: (info) => {
      console.error(`⚠ Provider fallback: ${info.from} → ${info.to} (${info.reason})`);
    },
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

  const permissionPolicy: PermissionPolicy = {
    strategy: nonInteractive ?? "auto-deny",
    riskThreshold,
  };

  const toolRuntime = new ToolRuntime(permissionRuntime, permissionPolicy, {
    ...(toolTimeoutMs !== undefined ? { defaultTimeoutMs: toolTimeoutMs } : {}),
  });
  let bgManager: BackgroundTaskManager | undefined;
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
    if (!noBash) {
      bgManager = new BackgroundTaskManager();
      registerBashTool(toolRuntime, workspaceRoot, bgManager);
      registerBackgroundTools(toolRuntime, bgManager);
    }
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

  const toolCalls: string[] = [];
  let runTurns = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  let totalCacheCreationTokens = 0;
  let totalReasoningTokens = 0;
  let lastErrorMessage: string | null = null;
  const usageTracker = new UsageTracker(providerKind, built.model, { enabled: true });

  const resolveUsageMeta = (usage: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    cacheCreationTokens?: number;
    reasoningTokens?: number;
  }) => {
    totalInputTokens += usage.inputTokens;
    totalOutputTokens += usage.outputTokens;
    totalCachedTokens += usage.cachedTokens ?? 0;
    totalCacheCreationTokens += usage.cacheCreationTokens ?? 0;
    totalReasoningTokens += usage.reasoningTokens ?? 0;
    const activeMeta = built.getActiveProviderMeta?.() ?? {
      provider: providerKind,
      model: built.model,
    };
    const deltaCost = usageTracker.recordTokens(
      {
        input_tokens: usage.inputTokens,
        cached_tokens: usage.cachedTokens ?? 0,
        cache_creation_tokens: usage.cacheCreationTokens ?? 0,
        output_tokens: usage.outputTokens,
        reasoning_tokens: usage.reasoningTokens ?? 0,
      },
      activeMeta,
    );
    return {
      provider: activeMeta.provider,
      model: activeMeta.model,
      costUsd: deltaCost.total_cost,
    };
  };

  if (subagent) {
    const subagentRuntime = new SubagentRuntime({
      provider: built.provider,
      journalPath,
      toolRuntime,
      permissionRuntime,
      permissionPolicy,
      maxDepth: subagentMaxDepth,
      signal: sigintController.signal,
      ...(subagentTimeoutMs !== undefined ? { timeoutMs: subagentTimeoutMs } : {}),
      ...(subagentMaxCostUsd !== undefined ? { maxCostUsd: subagentMaxCostUsd } : {}),
      onEvent: (event) => {
        if (event.type === "subagent:spawn" && event.childRunId) {
          activeSubagents.add(event.childRunId);
        } else if (event.type === "subagent:complete" && event.runId) {
          activeSubagents.delete(event.runId);
        }
      },
      agentLoopOptions: { resolveUsageMeta },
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
      await bgManager?.killAll().catch(() => {});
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
      await bgManager?.killAll().catch(() => {});
      await journal.close();
      process.exit(1);
    }
  }

  const mentionRes = expandFileMentions(rawPrompt, workspaceGuard);
  for (const w of mentionRes.warnings) {
    console.error(`[warn] ${w}`);
  }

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
  let response = "";
  let schemaValid: boolean | undefined;
  let parsedJson: unknown = undefined;
  let validationErrors: string[] = [];

  const extractLastAssistant = (msgs: MessageRecord[], fromIndex: number): string => {
    const slice = msgs.slice(fromIndex);
    const last = [...slice].reverse().find((m) => m.role === "assistant" && m.content);
    return last?.content ?? "";
  };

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
      resolveUsageMeta,
    });
    result = await loop.run(runId, mentionRes.expandedPrompt, history);
    response = extractLastAssistant(result.messages, history.length);

    if (responseFormat && result.exitCode === 0 && !result.cancelled) {
      const { extractJsonFromText, validateJsonSchema } = await import("@helm/provider-deepseek");

      const checkOutput = (
        text: string,
      ): { valid: boolean; parsed: unknown; errors: string[] } => {
        const extracted = extractJsonFromText(text);
        if (!extracted.ok) {
          return { valid: false, parsed: null, errors: [extracted.error] };
        }
        if (responseFormat.type === "json_schema") {
          const check = validateJsonSchema(extracted.value, responseFormat.schema);
          return { valid: check.valid, parsed: extracted.value, errors: check.errors };
        }
        if (!isPlainObject(extracted.value)) {
          return {
            valid: false,
            parsed: extracted.value,
            errors: ["Expected a JSON object for --response-format=json"],
          };
        }
        return { valid: true, parsed: extracted.value, errors: [] };
      };

      let check = checkOutput(response);
      if (!check.valid && !sigintController.signal.aborted) {
        const retryStart = result.messages.length;
        const correctivePrompt =
          `Your previous response failed JSON validation:\n` +
          check.errors.map((e) => `- ${e}`).join("\n") +
          `\nPlease respond ONLY with valid JSON matching the requested ` +
          (responseFormat.type === "json_schema"
            ? `schema "${responseFormat.name}".`
            : "JSON object format.");
        const retryResult = await loop.run(
          `${runId}-schema-retry`,
          correctivePrompt,
          result.messages,
        );
        result = retryResult;
        if (result.exitCode === 0 && !result.cancelled) {
          response = extractLastAssistant(result.messages, retryStart);
          check = checkOutput(response);
        }
      }

      schemaValid = check.valid;
      parsedJson = check.valid ? check.parsed : null;
      validationErrors = check.errors;
    }
  } finally {
    process.off("SIGINT", onSigint);
    if (wroteThinking) {
      process.stderr.write("\n");
      wroteThinking = false;
    }
    unsubscribeThinking?.();
    await bgManager?.killAll().catch(() => {});
    await journal.close();
  }

  const costUsd = usageTracker.getSessionCost().total_cost;
  const totalTurns = priorTurns + runTurns;
  const finalMeta = built.getActiveProviderMeta?.() ?? {
    provider: providerKind,
    model: built.model,
  };

  sessionStore.save({
    id: sessionId,
    title: rawPrompt.replace(/\s+/g, " ").trim().slice(0, 60) || sessionId,
    workspaceRoot,
    provider: finalMeta.provider,
    model: finalMeta.model,
    createdAt,
    updatedAt: new Date().toISOString(),
    turnCount: totalTurns,
    costUsd,
    messages: result.messages,
  });

  const payload = {
    sessionId,
    provider: finalMeta.provider,
    model: finalMeta.model,
    response,
    ...(responseFormat !== undefined
      ? {
          schemaValid: Boolean(schemaValid),
          parsedJson: schemaValid ? parsedJson : null,
          ...(validationErrors.length > 0 ? { validationErrors } : {}),
        }
      : {}),
    turns: runTurns,
    toolCalls,
    usage: {
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      cachedTokens: totalCachedTokens,
      ...(totalCacheCreationTokens > 0 ? { cacheCreationTokens: totalCacheCreationTokens } : {}),
      reasoningTokens: totalReasoningTokens,
      costUsd,
    },
    exitCode: result.exitCode,
    permissionDenied: result.permissionDenied,
    truncated: Boolean(result.truncated),
    error:
      result.exitCode !== 0
        ? lastErrorMessage
        : schemaValid === false
          ? `Schema validation failed: ${validationErrors.join("; ")}`
          : null,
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
  if (schemaValid === false) {
    console.error("Error: structured output validation failed:");
    for (const err of validationErrors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
}
