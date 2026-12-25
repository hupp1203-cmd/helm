# API Reference

Public API reference covering all 15 `@helm/*` workspace packages.

## `@helm/core`

Core types, error taxonomy, journal, token budget, and streaming bus.

### `RunEvent`

Discriminated union of 32 event types covering run/turn lifecycle (`turn:end` includes optional `finishReason?: string` & `truncated?: boolean`; `run:end` includes optional `truncated?: boolean`), tools, errors, retries, permissions, compaction, subagents, MCP, plugins, skills, hooks, memory, checkpoints, and usage (`usage:record`).

### `JsonlJournal`

```typescript
class JsonlJournal {
  constructor(path: string);
  open(): Promise<void>;
  append(event: RunEvent): Promise<void>;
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
  reasoningTokens?: number;
}

interface Provider {
  send(messages: Message[], signal?: AbortSignal): Promise<Message>;
  setTools?(tools: { name: string; description: string; parameters: Record<string, unknown> }[]): void;
}
```

Assistant `Message` entries support optional `toolCalls`, `reasoningContent`, `usage`, and `finishReason?: string`.

### `Tool`

```typescript
interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  riskLevel?: RiskLevel;
  execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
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
class StreamingBus {
  on(handler: StreamingEventHandler): () => void;
  off(handler: StreamingEventHandler): void;
  clear(): void;
  emit(event: StreamingEvent): void;
  resetStats(): void;
  get stats(): Readonly<StreamingStats>; // includes textChars & thinkingChars (synced with textTokens/thinkingTokens)
  get listenerCount(): number;
}
```

### Errors

- `HelmError`, `classifyAgentError(err)`, `providerError(...)`, `toolError(...)`, `harnessError(...)`

---

## `@helm/runtime`

Agent loop, tool execution, permissions, compaction, subagents, file tools, and bash tool.

### `AgentLoop`

```typescript
class AgentLoop {
  constructor(
    provider: Provider,
    toolRuntime: ToolRuntime,
    journal: JsonlJournal,
    options: AgentLoopOptions,
  );
  run(runId: string, userMessage: string, continueFrom?: MessageRecord[]): Promise<AgentLoopResult>;
}
```

`AgentLoopOptions` supports `maxTurns`, `signal`, `maxDurationMs`, `retryPolicy` (`DEFAULT_RETRY_POLICY`), `tokenBudget`, `budgetMode?: "cumulative" | "context-window"` (default `"cumulative"`), `contextBuilder`, `compaction`, `maxCompactionsPerRun` (default `1`), `parentRunId`, `hookRuntime`, `streamingBus`, `parallelReadOnlyTools`, `maxToolOutputChars` (default `64_000`), `resolveUsageMeta` (emits one authoritative per-turn `usage:record`), `onProviderResponse`, `onToolStart`, and `onToolComplete`. `AgentLoopResult` includes `truncated?: boolean`; `MessageRecord` includes `finishReason?: string`.

### `ToolRuntime`

```typescript
class ToolRuntime {
  constructor(permissionRuntime?: PermissionRuntime, permissionPolicy?: PermissionPolicy);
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
  execute(name: string, args: Record<string, unknown>, signal?: AbortSignal, opts?: { skipPermissionCheck?: boolean }): Promise<string>;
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
- `Compaction` takes `CompactionOptions` (`strategy`, `provider?`, `tokenCounter`, `keepRecentTurns?`, `systemPrompt?`) and exposes `compact(messages, tools, signal?)` (preserves tool call/result pairing and restores provider tool definitions).

### Built-in Tools & `WorkspaceGuard`

- `registerFileTools(toolRuntime, workspaceRoot)` registers 8 sandboxed tools (`read`, `write`, `edit` with `replaceAll`, `multi_edit`, `delete_file`, `ls`, `glob`, `grep`) and returns `WorkspaceGuard`.
- `registerBashTool(toolRuntime, workspaceRoot)` registers `bash` with `BashSafety` checks (incl. safe `chmod` and dev CLI allowlist; `BASH_TOOL_RISK_LEVEL`).
- `registerGitTools(toolRuntime, workspaceRoot, guard?)` registers `git_status`, `git_diff`, `git_log` (`GIT_TOOL_RISK_LEVELS`).
- `registerTaskTools(toolRuntime, store?)` registers `todo_write`, `todo_read` and returns `TaskStore` (`TASK_TOOL_RISK_LEVELS`).
- `registerWebFetchTool(toolRuntime, opts?)` registers `web_fetch` with SSRF blocking (`isBlockedUrl`), redirect checks, size capping, and `htmlToText` (`WEB_FETCH_TOOL_RISK_LEVEL`).
- `WorkspaceGuard.validate(filePath)` resolves canonical parent paths via `realpathSync` and blocks null bytes, escapes, symlink escapes, dangling symlinks, and symlink loops.

### `FallbackProvider` & `SubagentRuntime`

- `new FallbackProvider(providers, { onFallback? })` sequentially fails over on non-abort errors (rethrows `AbortError` immediately) and forwards `setTools()`, `getModel()`/`setModel()`, and `getMaxTokens()`/`setMaxTokens()`.
- `new SubagentRuntime(opts)` + `createSubagentTool(runtime, parentRunId, depth)` spawns nested agent loops sharing the journal with `parentRunId` and signal propagation.

---

## `@helm/provider-deepseek`

- `OpenAICompatibleProvider` (`apiKey`, `model?`, `baseURL?`, `defaultHeaders?`, `maxTokens?` default `16384`, `temperature?`, `maxRetries?`, `timeout?`, `includeUsage?`, `onText?`, `streamingBus?`), plus `getModel()`, `setModel(model)`, `getRawModel()`, `getContextWindowHint()`, `getMaxTokens()`, and `setMaxTokens(n)`.
- `normalizeModelId(model: string): NormalizedModelId` strips trailing `[1m]`/`[200k]`/`[128k]`/`[512k]`/`[2m]` suffixes for API calls and parses `contextWindowHint`.
- Multi-provider presets: `PROVIDER_PRESETS`, `VALID_PROVIDER_PRESETS`, `isProviderPresetName`, `resolvePresetConfig`, `createProviderFromPreset` (`deepseek`, `openai`, `openrouter`, `ollama`, `groq`, `cloudbase`, `custom`), supporting `maxTokens`, `rawModel`, and `contextWindowHint`.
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
- `createBuiltinSkills(deps)` (`BuiltinDeps` supports `extraCommands`, `trustHook`, `untrustHook`, `getTokenUsage?: () => TokenUsageSnapshot | undefined`, `getStreamingBus`).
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
  - `recordTokens(tokens): CostBreakdown` (returns incremental per-turn cost; zero-cost if disabled), `getTurnCount()`, `getCacheHitRate()` (`0..1`), `getSessionTokens()`, `getSessionCost()`, `getSessionDurationMs()`, `checkBudget()`, `saveSession()`, `formatSessionStatus()`, `formatDailyStatus()`, `getDailyStats()`, `getMonthlyStats()`.
- `UsageStorage(storageDir?)`, `calculateCost(...)`, `normalizeModelName(model)`, `lookupPrice(...)` (incl. `cloudbase` `hy4-flash`/`hy4`/`hy3`, `openrouter`, `openai` `o3`/`o4-mini`, `groq`, zero-cost `ollama` & `scripted`, `[1m]`/`[200k]` suffix stripping, and cross-provider lookup), `loadPriceTable(...)`, `checkBudget(...)`, `loadBudgetConfig(...)`.

---

## `@helm/memory`

- `MemoryStore(opts?: { userDir?: string; projectDir?: string; maxChars?: number; maxLines?: number })`:
  - `load()`, `getInstructionText()`, `getAutoText()`, `getRulesForFile(filePath)`, `writeAutoMemory(write)` (deduplicates entries), `writeProjectInstruction(content, heading?)`, `search(keyword)`, `clear(scope)` (`"session" | "project" | "user" | "all"`), `exportAll()`, `importAll(content)`.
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

- `EvalRunner`: `runCase(evalCase: EvalCase, suiteSignal?)`, `runSuite(cases: EvalCase[], opts?: EvalSuiteOptions)` (`concurrency`, `signal`, `stopOnFirstFailure`; preserves input order without sparse holes).
- `EvalCase` supports `maxTurns`, `maxDurationMs`, `signal`, `permissionPolicy`, `permissionRuntime`, and `resolveUsageMeta`.
- `evaluateAssertion(assertion, events, capturedMessages)`.
- Assertion types: `event:exists`, `event:order`, `tool:called`, `tool:count`, `tool:sequence`, `tool:denied`, `turns:max`, `tokens:max`, `cost:max`, `no:truncation`, `final:answer` (`contains`, `matches`, `regex`, journal fallback), `error:category`, `no:error`.

---

## `@helm/replay`

- `readJournal(filePath): ReadResult` (returns `{ events, warnings }`, validates against all 32 `RunEvent` types).
- `replayEvents(events, observer?)`.
- `filterEvents(events, { types?, runId?, since?, until? })`.
- `formatTimeline(events)` (subagent-indented chronological tree with paired tool durations, deduplicated usage lines showing cached/reasoning tokens, `(truncated)` markers, and summary footer).
- `computeStats(events): RunSummary` (includes `subagentCount`, `totalInputTokens`, `totalOutputTokens`, `totalCachedTokens`, `totalReasoningTokens`, `totalCostUsd`, with legacy duplicate `usage:record` deduplication & cumulative cost normalization).
- `ReadError`.

---

## `@helm/cli`

- Executable binary (`dist/bin/run.js`): `helm [repl]`, `helm ask` / `-p` / `--print`, `helm sessions [list|show|delete|export]`, `helm doctor`, `helm init`, `helm run`, `helm plugin add|list|remove`, `helm replay [--stats] [--timeline] [--filter] [--run-id]`, `helm eval [--json] [--concurrency]`, `--help`, `--version`.
- Helpers: `SessionStore` (`src/session-store.ts`), `computeUnifiedDiff` / `renderUnifiedDiff` (`src/diff.ts`), `expandFileMentions` (`src/mentions.ts`), `scaffoldWorkspace` (`src/init.ts`), `InputFrame` / `displayWidth` / `stripAnsi` / `measureInputLayout` (`src/input-frame.ts`), `formatToolSummary` / `argsPreview` (`src/transcript.ts`), `modelAbbr` (`src/status-bar.ts`).
- Exports `startRepl(config: ReplConfig)` from `src/repl.ts`.
