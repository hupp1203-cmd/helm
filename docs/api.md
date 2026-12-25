# API Reference

Public API reference covering all 15 `@helm/*` workspace packages.

## `@helm/core`

Core types, error taxonomy, journal, token budget, and streaming bus.

### `RunEvent`

Discriminated union of 32 event types covering run/turn lifecycle (`turn:end` includes optional `finishReason?: string` & `truncated?: boolean`; `run:end` includes optional `truncated?: boolean`), tools, errors, retries, permissions, compaction (`reason?: "budget_warning" | "context_overflow" | "manual"`), subagents (`subagent:complete` includes optional `turns`, `durationMs`, `inputTokens`, `outputTokens`, `costUsd`, `timedOut`, `budgetExceeded`), MCP, plugins, skills, hooks, memory, checkpoints, and usage (`usage:record`).

### `JsonlJournal`

```typescript
class JsonlJournal {
  constructor(path: string);
  open(): Promise<void>;
  append(event: RunEvent): Promise<void>;
  flush(): Promise<void>; // drains writeQueue and calls handle.datasync() if open
  isOpen(): boolean;
  getPath(): string;
  close(): Promise<void>;
}
```

### `RiskLevel`

```typescript
enum RiskLevel {
  LOW = "LOW",
  MEDIUM = "MEDIUM",
  HIGH = "HIGH",
  CRITICAL = "CRITICAL",
}
```

### `Provider` & `Message`

```typescript
interface TokenUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
  reasoningTokens?: number;
}

interface Provider {
  send(messages: Message[], signal?: AbortSignal): Promise<Message>;
  setTools?(tools: { name: string; description: string; parameters: Record<string, unknown> }[]): void;
}
```

Assistant `Message` entries support optional `toolCalls`, `reasoningContent`, `thinkingSignature?: string`, `usage`, and `finishReason?: string`.

### `Tool` & `ToolExecutionContext`

```typescript
interface ToolExecutionContext {
  onOutput?: (chunk: { stream: "stdout" | "stderr"; text: string }) => void;
}

interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  riskLevel?: RiskLevel;
  execute(
    args: Record<string, unknown>,
    signal?: AbortSignal,
    context?: ToolExecutionContext,
  ): Promise<string>;
}
```

### `TokenBudget`

```typescript
class TokenBudget {
  readonly maxTokens: number;
  readonly warnThreshold: number;
  constructor(maxTokens: number, warnThreshold?: number);
  consume(tokens: number): void;
  setUsed(tokens: number): void; // validates finite non-negative number
  reset(): void;
  get usedTokens(): number;
  get remainingTokens(): number;
  isWarning(): boolean;
  isExhausted(): boolean;
}
```

### `StreamingBus`

```typescript
// StreamingEvent includes:
//   { type: "tool_output_delta"; toolCallId: string; toolName: string; stream: "stdout" | "stderr"; text: string }
class StreamingBus {
  on(handler: StreamingEventHandler): () => void;
  off(handler: StreamingEventHandler): void;
  clear(): void;
  emit(event: StreamingEvent): void;
  resetStats(): void;
  get stats(): Readonly<StreamingStats>; // includes textChars, thinkingChars, toolOutputChars, toolOutputDeltaCount
  get listenerCount(): number;
}
```

### Errors

- `HelmError`, `classifyAgentError(err)`, `isContextLengthError(err: unknown): boolean`, `providerError(...)` (categories include `"context_overflow"` with `retryable: false`), `toolError(...)`, `harnessError(...)`

---

## `@helm/runtime`

Agent loop, tool execution, permissions, compaction, subagents, file tools, bash & background task manager, and git tools.

### `AgentLoop`

```typescript
class AgentLoop {
  constructor(
    provider: Provider,
    toolRuntime: ToolRuntime,
    journal: JsonlJournal,
    options: AgentLoopOptions,
  );
  setPlanMode(enabled: boolean): void;
  isPlanMode(): boolean;
  run(runId: string, userMessage: string, continueFrom?: MessageRecord[]): Promise<AgentLoopResult>;
}
```

`AgentLoopOptions` supports `maxTurns`, `signal`, `maxDurationMs`, `retryPolicy` (`DEFAULT_RETRY_POLICY`), `tokenBudget`, `budgetMode?: "cumulative" | "context-window"` (default `"cumulative"`), `contextBuilder`, `compaction`, `maxCompactionsPerRun` (default `1`), `maxOverflowRecoveries?: number` (default `2`; auto-compacts + fallback prunes on `isContextLengthError(err)` and retries once without consuming a network retry slot), `parentRunId`, `hookRuntime`, `streamingBus` (also forwards live `tool_output_delta` chunks via `onOutput` in sequential and parallel tool calls), `parallelReadOnlyTools`, `maxToolOutputChars` (default `64_000`), `planMode?: boolean` (blocks tools with `riskLevel !== RiskLevel.LOW` and journals `permission:denied` with `reason: "plan mode"`), `resolveUsageMeta` (emits one authoritative per-turn `usage:record`), `onProviderResponse`, `onToolStart`, and `onToolComplete`. `AgentLoopResult` includes `truncated?: boolean`; `MessageRecord` includes `thinkingSignature?: string` and `finishReason?: string`.

### `ToolRuntime`

```typescript
interface ToolRuntimeOptions {
  defaultTimeoutMs?: number;
}

class ToolRuntime {
  constructor(permissionRuntime?: PermissionRuntime, permissionPolicy?: PermissionPolicy, options?: ToolRuntimeOptions);
  setDefaultTimeout(ms: number | undefined): void;
  getDefaultTimeout(): number | undefined;
  setPermissionPolicy(policy: PermissionPolicy | undefined): void;
  getPermissionPolicy(): PermissionPolicy | undefined;
  setApprovalHandler(handler: ApprovalHandler | undefined): void;
  hasApprovalHandler(): boolean;
  requestApproval(toolName: string, args: Record<string, unknown>, decision: PermissionDecision): Promise<PermissionDecision>;
  register(tool: Tool): void;
  replace(tool: Tool): void;
  unregister(name: string): boolean;
  has(name: string): boolean;
  get(name: string): Tool | undefined;
  list(): Tool[];
  getToolNames(): string[];
  checkPermission(toolName: string, args: Record<string, unknown>): PermissionDecision | null;
  execute(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    opts?: { skipPermissionCheck?: boolean; timeoutMs?: number; onOutput?: ToolExecutionContext["onOutput"] },
  ): Promise<string>;
}
```

### `PermissionRuntime`

```typescript
class PermissionRuntime {
  allow(rule: Permission): void;
  deny(rule: Permission): void;
  isExplicitlyDenied(toolName: string): boolean;
  check(toolName: string, args: Record<string, unknown>, options?: PermissionCheckOptions): PermissionDecision;
}
```

### `ContextBuilder`, `TokenCounter`, & `Compaction`

- `CharTokenCounter` implements `TokenCounter`.
- `ContextBuilder.build({ systemPrompt, messages, toolDefs })` returns `{ systemPrompt, messages, toolDefs, estimatedTokens }`.
- `pruneToolOutputs(messages: Message[], opts?: { keepRecentTurns?: number; maxToolOutputChars?: number }): { messages: Message[]; prunedCount: number; charsSaved: number }` replaces oversized stale `tool` outputs outside recent turns with concise head+tail previews while preserving `toolCallId` pairing.
- `Compaction` takes `CompactionOptions` (`strategy`, `provider?`, `tokenCounter`, `keepRecentTurns?`, `systemPrompt?`, `pruneStaleToolOutputs?: boolean`, `pruneThresholdChars?: number`) and exposes `compact(messages, tools, signal?)` (optional zero-LLM stale tool-output pruning fast path, preserves tool call/result pairing, restores provider tool definitions; `CompactionResult` includes optional `prunedToolOutputs` & `pruneCharsSaved`).

### Built-in Tools, `BackgroundTaskManager` & `WorkspaceGuard`

- `registerFileTools(toolRuntime, workspaceRoot)` registers 9 sandboxed tools (`read` w/ `withLineNumbers`, `write`, `edit` w/ `replaceAll` & fuzzy closest-match hint, `multi_edit`, atomic multi-file `apply_patch`, `delete_file`, `ls`, DP `glob` + `.gitignore`, `grep` w/ `contextLines`/`filesOnly`/`.gitignore`) and returns `WorkspaceGuard` (`FILE_TOOL_RISK_LEVELS`).
- File tool helpers: `parseUnifiedDiff(patchText): ParsedFilePatch[]`, `createApplyPatchTool(opts)`, `expandBraces(pattern, maxExpansions?)`, `matchGlob(pattern, target)`, `GitignoreMatcher`, `loadRootGitignore(workspaceRoot)`.
- `BackgroundTaskManager(opts?)`: `start(command, { cwd, env, maxOutputBytes? })`, `get(id)`, `list()`, `runningCount()`, `getOutput(id, { tailLines?, waitMs?, signal? })`, `kill(id)`, `killAll()`.
- `registerBashTool(toolRuntime, workspaceRoot, bgManager?)` registers `bash` (`BASH_TOOL_RISK_LEVEL`; streams live stdout/stderr chunks via `ToolExecutionContext.onOutput`, returns `timedOut: boolean`, hardened force-settle kill, optional `background: true`).
- `registerBackgroundTools(toolRuntime, bgManager)` registers `bash_output` (`RiskLevel.LOW`) and `bash_kill` (`RiskLevel.HIGH`) (`createBashOutputTool`, `createBashKillTool`, `BACKGROUND_TOOL_RISK_LEVELS`).
- `registerGitTools(toolRuntime, workspaceRoot, guard?)` registers 6 tools: read-only `git_status`, `git_diff`, `git_log` (`RiskLevel.LOW`) plus write tools `git_branch` (`MEDIUM`), `git_stage` (`MEDIUM`), and `git_commit` (`HIGH`) (`createGitBranchTool`, `createGitStageTool`, `createGitCommitTool`, `validateBranchName`, `isSensitivePath`, `GIT_TOOL_RISK_LEVELS`).
- `registerTaskTools(toolRuntime, store?)` registers `todo_write`, `todo_read` and returns `TaskStore` (`TASK_TOOL_RISK_LEVELS`).
- `registerWebFetchTool(toolRuntime, opts?: WebFetchToolOptions)` registers `web_fetch` with URL + per-hop DNS SSRF blocking (`isBlockedUrl`, `resolveDns?: boolean` defaulting ON in production, injectable `dnsLookup?: (hostname: string) => Promise<string[]>`), redirect checks canceling 3xx bodies, size capping, and `htmlToText` (`WEB_FETCH_TOOL_RISK_LEVEL`).
- `WorkspaceGuard.validate(filePath)` resolves canonical parent paths via `realpathSync` and blocks null bytes, escapes, symlink escapes, dangling symlinks, and symlink loops.

### `FallbackProvider` & `SubagentRuntime`

- `new FallbackProvider(providers, { onFallback?, shouldFallback? })` sequentially fails over on non-abort errors (rethrows `AbortError` immediately; `shouldFallback?: (err, index) => boolean` gates failover), exposes `getLastUsedIndex(): number` and `getLastUsedProvider(): Provider`, and forwards `setTools()`, `getModel()`/`setModel()`, `getRawModel()`, `getContextWindowHint()`, `getMaxTokens()`/`setMaxTokens()`, `getPromptCaching()`/`setPromptCaching()`, `getResponseFormat()`/`setResponseFormat()`, and `setStreamingBus()`.
- `new SubagentRuntime(opts: SubagentRuntimeOptions)` + `createSubagentTool(runtime, parentRunId, depth)` spawns nested agent loops sharing the journal with `parentRunId` and signal propagation; supports `onEvent?: (event: RunEvent) => void | Promise<void>` (error-isolated), `timeoutMs?: number`, `maxCostUsd?: number`, and per-call `SubagentSpawnLimits` (`timeoutMs`, `maxCostUsd`, clamped to runtime caps), populating direct-child metrics (`childRunId`, `turns`, `durationMs`, `inputTokens`, `outputTokens`, `costUsd`, `timedOut`, `budgetExceeded`) on both `SubagentResult` and `"subagent:complete"`.

---

## `@helm/provider-deepseek`

- `ConfigurableProvider extends Provider`: common provider interface (`getModel`, `setModel`, `getRawModel`, `getContextWindowHint`, `getMaxTokens`, `setMaxTokens`, `setStreamingBus`, plus optional `getResponseFormat?`, `setResponseFormat?`, `getPromptCaching?`, `setPromptCaching?`).
- Live connectivity probing (`src/probe.ts`):
  - `probeProvider(options: ProbeProviderOptions): Promise<ProbeProviderResult>` — sends a minimal non-streaming `max_tokens: 1` request across all 10 presets (handling `[1m]`/`[200k]` normalization, OpenAI `/chat/completions`, and Anthropic `/v1/messages` with `x-api-key` or CloudBase `Bearer` auth), bounded by `timeoutMs` (default `10_000`), with injectable `fetchFn` and secret redaction (`[REDACTED]`).
- Structured output & zero-dep JSON Schema validation (`src/json-schema.ts`):
  - `ResponseFormatOption = { type: "json_object" } | { type: "json_schema"; name: string; schema: Record<string, unknown>; strict?: boolean }`.
  - `validateJsonSchema(data, schema, path?): JsonSchemaValidationResult` (`{ valid: boolean; errors: string[] }`).
  - `extractJsonFromText(text): ExtractJsonResult` (`{ ok: true; value: unknown; raw: string } | { ok: false; error: string }`).
- `AnthropicProvider implements ConfigurableProvider` (`AnthropicProviderOptions`: `apiKey`, `model?` default `"claude-sonnet-4"`, `baseURL?` default `"https://api.anthropic.com"`, `maxTokens?` default `16384`, `temperature?`, `timeout?`, `defaultHeaders?`, `anthropicVersion?`, `authStyle?: "x-api-key" | "bearer" | "auto"`, `promptCaching?` + `getPromptCaching()`/`setPromptCaching()`, `responseFormat?` + `getResponseFormat()`/`setResponseFormat()`, `thinkingBudgetTokens?`, `onText?`, `streamingBus?`, `fetchFn?`; classifies HTTP `400`/`413`/`422` & SSE context-length errors as `"context_overflow"`) — zero-dependency native Anthropic Messages API provider.
- Helpers: `helmToAnthropicMessages(messages, options?)`, `normalizeAnthropicURL(baseURL)`.
- `OpenAICompatibleProvider implements ConfigurableProvider` (`apiKey`, `model?`, `baseURL?`, `defaultHeaders?`, `maxTokens?` default `16384`, `temperature?`, `maxRetries?`, `timeout?`, `includeUsage?` with HTTP 400 `stream_options` fallback, `stream?` default `true`, `reasoningEffort?: "low" | "medium" | "high"`, `responseFormat?: ResponseFormatOption` with HTTP 400 `json_schema` → `json_object` fallback + `getResponseFormat()`/`setResponseFormat()`, classifies HTTP `400`/`413`/`422` context-length errors as `"context_overflow"`, `onText?`, `streamingBus?`).
- `normalizeModelId(model: string): NormalizedModelId` strips trailing `[1m]`/`[200k]`/`[128k]`/`[512k]`/`[2m]` suffixes for API calls and parses `contextWindowHint`.
- Multi-provider presets (10 total): `PROVIDER_PRESETS`, `VALID_PROVIDER_PRESETS`, `isProviderPresetName`, `resolvePresetConfig`, `createProviderFromPreset(...) -> ConfigurableProvider` (`deepseek`, `openai`, `gemini` w/ `GEMINI_API_KEY`/`GOOGLE_API_KEY` fallback & `GEMINI_BASE_URL`/`GEMINI_MODEL` overrides, `openrouter`, `ollama`, `groq`, `cloudbase`, `anthropic`, `cloudbase-anthropic`, `custom`; forwards `promptCaching` and `responseFormat`).
- `OpenAITokenCounter` (zero-arg constructor implementing `TokenCounter`).

---

## `@helm/mcp`

- `McpRegistry(journal, runId)`:
  - `connect(servers: AnyMcpServerConfig[])` supports `transport: "stdio"` (default), `"sse"`, and `"streamableHttp"`, with `AbortSignal`/timeout propagation, cross-server tool name disambiguation, and JSON-RPC error/structuredContent propagation.
  - `tools(): Tool[]`, `instructions(): string`, `disconnect(): Promise<void>`.

---

## `@helm/plugin`

- `PluginLoader(opts)`: `loadAll()`, `loadOne(dir)`, `unload(name)`, `getTools()`, `getLoadedPlugins()`, `count`, `destroyAll()`.
- Manifest helpers: `readManifest(dir)`, `validateManifest(manifest)` (strict SemVer, entry containment, prototype-key rejection).
- Installer helpers: `validatePackageSpec(spec)`, `isValidNpmPackageName(name)`, `installPlugin(spec, targetDir?)`, `uninstallPlugin(name, targetDir?)`, `listInstalledPlugins(targetDir?)`.

---

## `@helm/skill`

- `SkillRegistry(opts)`: `register(skill): boolean` (`false` on collision, first wins), `unregister(name): boolean`, `get(name)`, `has(name)`, `list()`, `execute(name, input, ctx)`.
- `createBuiltinSkills(deps)`, `createCostSkill(deps)` (`/cost`), and `createHistorySkill(deps)` (`/history [n]`, default last 20 prompts, numbered): `BuiltinDeps` supports `extraCommands`, `trustHook`, `untrustHook`, `getUsageStatus`, `getCostBreakdown?: () => string`, `getPromptHistory?: (limit?: number) => string[]`, `getTokenUsage?: () => TokenUsageSnapshot | undefined`, `getStreamingBus`.
- `loadUserSkills(extraDirs?)`, `loadSkillFile(filePath)` (`.ts`, `.js`, `.mjs`, and `.md` prompt skills), `parseSkillFrontmatter(raw): ParsedSkillFrontmatter`, `parseSkillInput(raw)`.

---

## `@helm/prompt`

- `PromptBuilder.create(loaderOptions?)`:
  - `.withProvider(name)`, `.useTemplate(name)`, `.useTemplateFile(filePath)`, `.registerBuiltins(opts)`, `.loadVarsFiles()`, `.setVariables(vars)`, `.applyOutputStyle(name)`, `.append(text)`, `.setSystemPromptOverride(val)`, `.clone()`, `.build()`.
- `buildDefaultPrompt(opts?)`, `renderTemplate(template, vars, opts?: RenderTemplateOptions)`, `isTemplateTruthy(v)`, `VariableRegistry` (`set`, `get`, `delete`, `clone`), `ParsedOutputStyle`.

---

## `@helm/hooks`

- `HookRuntime(options?: HookRuntimeOptions)`:
  - `execute(event: HookEvent, context?, signal?: AbortSignal): Promise<HookAggregateResult | null>`
  - `hasHooksFor(event, toolName?)`, `getConfig()`, `getTrust()`.
- Helpers: `isSafeRegex(pattern)`, `buildHookEnv(...)` (secret-filtered env with `HELM_HOOK_EVENT`, `HELM_SESSION_ID`, `HELM_CWD`, `HELM_TOOL_NAME`).
- Events: `session:start`, `session:end`, `user:prompt`, `pre:tool`, `post:tool`, `turn:start`, `turn:end`, `error`.

---

## `@helm/telemetry`

- `loadTelemetryConfig(env?)` reads `HELM_*` environment variables.
- `TelemetryManager(config?)`: `startSession(sessionId, model?, provider?)`, `endSession()`, `recordApiRequest(...)`, `recordToolCall(...)`, `recordHookExecute(...)`, `flush()`, `shutdown()`.
- `traces` (`TracesCollector`) emits non-zero W3C 32-char `traceId` / 16-char `spanId` with W3C `traceparent` format/parse helpers; `metrics` (`MetricsCollector`) supports counters, histograms, `gauge()`, `snapshot()`, and `reset()`.

---

## `@helm/usage`

- `UsageTracker(provider: string, model: string, options?: UsageTrackerOptions)`:
  - `getModel()`, `getProvider()`, `setModel(model, provider?)` (incremental cost accumulation preserves prior turns on model switch).
  - `recordTokens(tokens, override?: { provider?: string; model?: string }): CostBreakdown` (supports optional `override` to price fallback turns using the active fallback provider/model without mutating `getProvider()`/`getModel()`, optional `cache_creation_tokens?: number` and `cache_write_cost?: number`; returns incremental per-turn cost; zero-cost if disabled), `getTurnCount()`, `getCacheHitRate()` (`0..1`), `getSessionTokens()`, `getSessionCost()`, `getSessionDurationMs()`, `checkBudget()`, `saveSession()`, `formatSessionStatus()`, `formatCostBreakdown()` (per-component USD breakdown, cache hit %, and estimated cache savings), `formatDailyStatus()`, `getDailyStats()`, `getWeeklyStats(): PeriodStats`, `getMonthlyStats()`, `pruneUsage(days: number): number`.
- `ModelPrice` supports optional `cacheWrite?: number` (defaults to `input * 1.25` when `cache_creation_tokens > 0`); `PeriodStats` aliases `UsageStats`.
- `UsageStorage(storageDir?)`: `record()`, `loadDay()`, `loadToday()`, `aggregate()`, `getDailyStats()`, `getWeeklyStats(): PeriodStats` (rolling 7 UTC days), `getMonthlyStats()`, `pruneOlderThan(days: number): number` (atomic temp+rename rewrite and empty-file cleanup).
- `calculateCost(...)`, `normalizeModelName(model)`, `lookupPrice(...)` (incl. `gemini` `gemini-2.5-pro`/`gemini-2.5-flash`/`gemini-2.5-flash-lite`/`gemini-2.0-flash`/`gemini-3-pro`/`gemini-3-flash`, `openrouter` `google/gemini-2.5-pro`/`google/gemini-2.5-flash`, `cloudbase-anthropic`, `cloudbase` `hy4-flash`/`hy4.1-flash`/`hy4`/`hy3`, `anthropic` `claude-sonnet-4-5`/`claude-opus-4-1`/`claude-haiku-4-5`, `openai` `o3`/`o4-mini`, `groq`, zero-cost `ollama` & `scripted`, `[1m]`/`[200k]` suffix stripping, and cross-provider lookup), `loadPriceTable(...)`, `checkBudget(...)`, `loadBudgetConfig(...)`.

---

## `@helm/memory`

- `MemoryStore(opts?: { userDir?: string; projectDir?: string; maxChars?: number; maxLines?: number })`:
  - `load()` (guards against >1MB oversized files, NUL-byte binary files, symlink escapes outside memory dirs, and dangling/cyclic symlinks — recording clean errors without crashing), `getInstructionText()`, `getAutoText()`, `getRulesForFile(filePath)`, `writeAutoMemory(write)` (atomic temp+rename write, deduplicates entries), `writeProjectInstruction(content, heading?)` (atomic temp+rename write), `search(keyword)`, `clear(scope)` (`"session" | "project" | "user" | "all"`), `exportAll()`, `importAll(content)` (atomic temp+rename writes).
- Helpers: `detectAutoMemoryTriggers(userMsg, assistantMsg)`, `createAutoMemoryWrite(...)`, `normalizeAutoMemoryContent`, `isDuplicateAutoMemory`, `matchGlob` (ReDoS-proof DP matcher), `matchesGlobs`, `filterRulesForFile`.

---

## `@helm/checkpoint`

- `CheckpointManager(opts: CheckpointManagerOptions)`:
  - `snapshotFile(filePath)` (workspace-contained via `realpathSync`, captures `existed: false`, full-buffer binary/UTF-8 detection with `base64`, and POSIX `mode`).
  - `createFromFileEdit(filePaths, convIndex, desc?, preSnapshots?)`, `createFromPrompt(text, convIndex)`, `createSessionStart(convIndex)`.
  - `list()`, `listAll()`, `get(id)`, `restore(id, action)` (restores POSIX `mode` and cleans up newly created files), `clean()`, `gitCheckpoint(action, message?)` (handles unborn HEAD and untracked files).
- `CheckpointStore`: `snapshotFile(filePath, maxFileSize?, allowMissing = false)`.

---

## `@helm/eval`

- `EvalRunner`: `runCase(evalCase: EvalCase, suiteSignal?, suiteProvider?)`, `runSuite(cases: EvalCase[], opts?: EvalSuiteOptions)` (`concurrency`, `signal`, `stopOnFirstFailure`, `retries?: number` default `0`, `defaultProvider?: Provider`, `providerFactory?: (evalCase: EvalCase) => Provider`; preserves input order without sparse holes).
- `EvalCase` accepts either an optional custom/live `provider?: Provider` or `script?: ScriptedResponse[]` (precedence: `evalCase.provider` > `providerFactory` > `defaultProvider` > `ScriptedProvider(script)`), plus `retries?: number` (overrides suite `retries`), `maxTurns`, `maxDurationMs`, `signal`, `permissionPolicy`, `permissionRuntime`, and `resolveUsageMeta`.
- `EvalCaseResult` populates optional `turns`, `durationMs`, `costUsd`, and `attempts?: number`.
- `EvalSuiteResult` populates optional aggregate `totalDurationMs`, `p50DurationMs`, `p95DurationMs`, and `totalCostUsd`.
- `formatEvalMarkdown(result: EvalSuiteResult): string` renders a Markdown pass/fail table with `p50`/`p95` duration in the summary header, conditional `Retries` summary + `Attempts` column when any case retried, per-case assertions, turns, duration, cost, and failed assertion details.
- `evaluateAssertion(assertion, events, capturedMessages)`.
- Assertion types: `event:exists`, `event:order`, `tool:called`, `tool:count`, `tool:sequence`, `tool:denied`, `turns:max`, `tokens:max`, `cost:max`, `no:truncation`, `final:answer` (`contains`, `matches`, `regex`, journal fallback), `json:valid` (bare + fenced JSON), `json:has-keys` (`expected`/`keys: string[]`), `error:category`, `no:error`.

---

## `@helm/replay`

- `readJournal(filePath): ReadResult` (returns `{ events, warnings }`, validates against all 32 `RunEvent` types).
- `replayEvents(events, observer?)`.
- `filterEvents(events, { types?, runId?, since?, until? })`.
- `computeStats(events): RunSummary` (`ReplayStats` alias): includes `subagentCount`, optional `subagentStats?: SubagentSummaryStats` (`{ count, completedCount, failedCount, timedOutCount, budgetExceededCount, totalTurns, totalDurationMs, totalInputTokens, totalOutputTokens, totalCostUsd, runs: SubagentRunStats[] }` built without double-counting top-level totals, preferring derived `childUsage.costUsd` over zero placeholders), `totalInputTokens`, `totalOutputTokens`, `totalCachedTokens`, `totalReasoningTokens`, `totalCostUsd`, with legacy duplicate `usage:record` deduplication & cumulative cost normalization.
- `computeToolMetrics(events): Record<string, ToolLatencyStats>` (`{ count, errorCount, avgMs, p50Ms, p95Ms, maxMs }`, pairing `tool:call` → `tool:result` via `${runId}:${toolCallId ?? toolName}`).
- `compareRuns(baselineEvents, candidateEvents): RunComparison` & `formatComparisonMarkdown(comparison, labels?)` — A/B comparison across turns, duration, exit code, subagents (shown in Markdown when either run has subagents), errors, retries, tokens, cache hit rate, cost, and per-tool counts/errors/avg latencies (safe zero-baseline `pctChange: null`).
- `formatTimeline(events, options?: TimelineFilterOptions)` (`{ toolName?, errorsOnly?, runId? }`) — subagent-indented chronological tree with paired tool durations (retained even under `errorsOnly`), optional `(N turns · X.Xs · $Y)` & flags on `subagent:complete`, deduplicated usage lines showing cached/reasoning tokens, `(truncated)` markers, and summary footer.
- `formatMarkdownReport(events): string` (Run Summary table, per-tool latency & error table, optional `## Subagents` breakdown table, dynamically fenced execution timeline).
- `formatHtmlReport(events): string` (self-contained zero-external-dependency HTML5 report with embedded CSS, KPI cards, token/cache/cost breakdown, per-tool latency table, optional `Subagents` table, color-coded timeline, strictly HTML-escaped against XSS).
- `ReadError`.

---

## `@helm/cli`

- Executable binary (`dist/bin/run.js`, thin dispatcher in `bin/run.ts`): `helm [repl]` (`--subagent-timeout`, `--subagent-max-cost`), `helm ask` / `-p` / `--print` (`--response-format=json`, `--schema=<path>`, `--prompt-cache`, `--subagent`, `--subagent-timeout`, `--subagent-max-cost`), `helm sessions [list|show|search <q>|prune [--keep] [--older-than]|delete|export]`, `helm doctor [--probe --provider=... --model=... --base-url=... --api-key=... --timeout=...]`, `helm init`, `helm run`, `helm plugin add|list|remove`, `helm replay [--stats] [--timeline] [--filter-tool=<name>] [--errors-only] [--run-id=<id>] [--export=md|html] [--output] [--filter]` & `helm replay compare <base> <cand> [--json] [--output]`, `helm eval [--provider=...] [--prompt-cache] [--retries=<n>] [--json] [--markdown] [--output] [--concurrency]`, `--help`, `--version`.
- Modular CLI architecture: `src/cli-config.ts`, `src/provider-factory.ts` (`BuildProviderOptions.onFallback`, `BuiltProvider.getActiveProviderMeta()`), `src/repl-args.ts`, `src/commands/{ask,batch,inspect,admin}.ts`, `src/repl.ts` + `src/repl-{types,ui,menu,journal,commands,turn,approval,input,setup}.ts` (with `formatSubagentEvent` / `handleSubagentEvent` live subagent cards, `activeSubagents` `StreamingBus` mute isolation, and parent cost rollup).
- Helpers: `SessionStore` w/ `search()` & `prune()` (`src/session-store.ts`), `computeUnifiedDiff` / `renderUnifiedDiff` (`src/diff.ts`), `expandFileMentions` (`src/mentions.ts`), `scaffoldWorkspace` (`src/init.ts`), `InputFrame` / `displayWidth` / `stripAnsi` / `measureInputLayout` (`src/input-frame.ts`), `formatToolSummary` / `argsPreview` (`src/transcript.ts`), `modelAbbr` (`src/status-bar.ts`).
- Exports `startRepl(config: ReplConfig)`, `ReplConfig`, `ReplProviderKind`, `McpServerFlag` from `src/repl.ts`.
