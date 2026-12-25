# API Reference

Public API reference covering all 15 `@helm/*` workspace packages.

## `@helm/core`

Core types, error taxonomy, journal, token budget, and streaming bus.

### `RunEvent`

Discriminated union of 32 event types covering run/turn lifecycle, tools, errors, retries, permissions, compaction, subagents, MCP, plugins, skills, hooks, memory, checkpoints, and usage (`usage:record`).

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
  get usedTokens(): number;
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
  get stats(): Readonly<StreamingStats>;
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

`AgentLoopOptions` supports `maxTurns`, `signal`, `maxDurationMs`, `retryPolicy` (`DEFAULT_RETRY_POLICY`), `tokenBudget`, `contextBuilder`, `compaction`, `maxCompactionsPerRun` (default `1`), `parentRunId`, `hookRuntime`, `streamingBus`, `parallelReadOnlyTools`, `onProviderResponse`, `onToolStart`, and `onToolComplete`.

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
- `Compaction` takes `CompactionOptions` (`strategy`, `provider?`, `tokenCounter`, `keepRecentTurns?`, `systemPrompt?`) and exposes `compact(messages, tools, signal?)`.

### Built-in Tools & `WorkspaceGuard`

- `registerFileTools(toolRuntime, workspaceRoot)` registers 8 sandboxed tools (`read`, `write`, `edit`, `multi_edit`, `delete_file`, `ls`, `glob`, `grep`) and returns `WorkspaceGuard`.
- `registerBashTool(toolRuntime, workspaceRoot)` registers `bash` with `BashSafety` checks (`BASH_TOOL_RISK_LEVEL`).
- `registerGitTools(toolRuntime, workspaceRoot, guard?)` registers `git_status`, `git_diff`, `git_log` (`GIT_TOOL_RISK_LEVELS`).
- `registerTaskTools(toolRuntime, store?)` registers `todo_write`, `todo_read` and returns `TaskStore` (`TASK_TOOL_RISK_LEVELS`).
- `registerWebFetchTool(toolRuntime, opts?)` registers `web_fetch` with SSRF blocking (`isBlockedUrl`), redirect checks, size capping, and `htmlToText` (`WEB_FETCH_TOOL_RISK_LEVEL`).
- `WorkspaceGuard.validate(filePath)` resolves canonical paths and blocks escapes, symlink escapes, dangling symlinks, and symlink loops.

### `FallbackProvider` & `SubagentRuntime`

- `new FallbackProvider(providers, { onFallback? })` sequentially fails over on non-abort errors (rethrows `AbortError` immediately).
- `new SubagentRuntime(opts)` + `createSubagentTool(runtime, parentRunId, depth)` spawns nested agent loops sharing the journal with `parentRunId`.

---

## `@helm/provider-deepseek`

- `OpenAICompatibleProvider` (`apiKey`, `model?`, `baseURL?`, `defaultHeaders?`, `maxTokens?`, `temperature?`, `maxRetries?`, `timeout?`, `includeUsage?`, `onText?`, `streamingBus?`), plus `getModel()` and `setModel(model)`.
- Multi-provider presets: `PROVIDER_PRESETS`, `VALID_PROVIDER_PRESETS`, `isProviderPresetName`, `resolvePresetConfig`, `createProviderFromPreset` (`deepseek`, `openai`, `openrouter`, `ollama`, `groq`).
- `OpenAITokenCounter` (zero-arg constructor implementing `TokenCounter`).

---

## `@helm/mcp`

- `McpRegistry(journal, runId)`:
  - `connect(servers: AnyMcpServerConfig[])` supports `transport: "stdio"` (default), `"sse"`, and `"streamableHttp"`.
  - `tools(): Tool[]`, `instructions(): string`, `disconnect(): Promise<void>`.

---

## `@helm/plugin`

- `PluginLoader(opts)`: `loadAll()`, `getTools()`, `getLoadedPlugins()`, `count`, `destroyAll()`.
- Manifest helpers: `readManifest(dir)`, `validateManifest(manifest)`.
- Installer helpers: `installPlugin(spec, targetDir?)`, `uninstallPlugin(name, targetDir?)`, `listInstalledPlugins(targetDir?)`.

---

## `@helm/skill`

- `SkillRegistry(opts)`: `register(skill)`, `list()`, `execute(name, input, ctx)`.
- `createBuiltinSkills(deps)` (supports `extraCommands`, `trustHook`, `untrustHook`).
- `loadUserSkills(dir?)`, `parseSkillInput(raw)`.

---

## `@helm/prompt`

- `PromptBuilder.create(loaderOptions?)`:
  - `.withProvider(name)`, `.useTemplate(name)`, `.useTemplateFile(filePath)`, `.registerBuiltins(opts)`, `.loadVarsFiles()`, `.setVariables(vars)`, `.applyOutputStyle(name)`, `.append(text)`, `.setSystemPromptOverride(val)`, `.build()`.

---

## `@helm/hooks`

- `HookRuntime(options?: HookRuntimeOptions)`:
  - `execute(event: HookEvent, context?): Promise<HookAggregateResult | null>`
  - `hasHooksFor(event, toolName?)`, `getConfig()`, `getTrust()`.
- Events: `session:start`, `session:end`, `user:prompt`, `pre:tool`, `post:tool`, `turn:start`, `turn:end`, `error`.

---

## `@helm/telemetry`

- `loadTelemetryConfig(env?)` reads `HELM_*` environment variables.
- `TelemetryManager(config?)`: `startSession(sessionId, model?, provider?)`, `endSession()`, `recordApiRequest(...)`, `recordToolCall(...)`, `recordHookExecute(...)`, `flush()`, `shutdown()`.
- `traces` (`TracesCollector`) emits W3C 32-char `traceId` and 16-char `spanId`.

---

## `@helm/usage`

- `UsageTracker(provider: string, model: string, options?: UsageTrackerOptions)`:
  - `getModel()`, `getProvider()`, `setModel(model, provider?)` (incremental cost accumulation preserves prior turns on model switch).
  - `recordTokens(tokens)`, `getSessionTokens()`, `getSessionCost()`, `getSessionDurationMs()`, `checkBudget()`, `saveSession()`, `formatSessionStatus()`, `formatDailyStatus()`, `getDailyStats()`, `getMonthlyStats()`.
- `UsageStorage(storageDir?)`, `calculateCost(...)`, `lookupPrice(...)` (incl. `groq`, zero-cost `ollama` & `scripted`), `loadPriceTable(...)`, `checkBudget(...)`, `loadBudgetConfig(...)`.

---

## `@helm/memory`

- `MemoryStore(opts?: { userDir?: string; projectDir?: string; maxChars?: number; maxLines?: number })`:
  - `load()`, `getInstructionText()`, `getAutoText()`, `getRulesForFile(filePath)`, `writeAutoMemory(write)`, `writeProjectInstruction(content, heading?)`, `search(keyword)`, `clear(scope)`, `exportAll()`, `importAll(content)`.
- Helpers: `detectAutoMemoryTriggers(userMsg, assistantMsg)`, `createAutoMemoryWrite(...)`, `matchGlob`, `matchesGlobs`, `filterRulesForFile`.

---

## `@helm/checkpoint`

- `CheckpointManager(opts: CheckpointManagerOptions)`:
  - `snapshotFile(filePath)` (captures pre-edit snapshot including `existed: false`, binary `base64`, and file `mode`).
  - `createFromFileEdit(filePaths, convIndex, desc?, preSnapshots?)`, `createFromPrompt(text, convIndex)`, `createSessionStart(convIndex)`.
  - `list()`, `listAll()`, `get(id)`, `restore(id, action)`, `clean()`, `gitCheckpoint(action, message?)`.
- `CheckpointStore`: `snapshotFile(filePath, maxFileSize?, allowMissing = false)`.

---

## `@helm/eval`

- `EvalRunner`: `runCase(evalCase: EvalCase)`, `runSuite(cases: EvalCase[], opts?: { concurrency?: number })` (bounded parallelism preserving input order).
- `evaluateAssertion(assertion, events, capturedMessages)`.
- Assertion types: `event:exists`, `event:order`, `tool:called`, `tool:count`, `turns:max`, `cost:max`, `final:answer`, `error:category`, `no:error`.

---

## `@helm/replay`

- `readJournal(filePath): ReadResult` (returns `{ events, warnings }`, validates against all 32 `RunEvent` types).
- `replayEvents(events, observer?)`.
- `filterEvents(events, { types?, runId?, since?, until? })`.
- `formatTimeline(events)` (subagent-indented chronological tree with paired tool durations and summary footer).
- `computeStats(events): RunSummary` (includes `subagentCount`, `totalInputTokens`, `totalOutputTokens`, `totalCostUsd`).
- `ReadError`.

---

## `@helm/cli`

- Executable binary (`dist/bin/run.js`): `helm [repl]`, `helm ask` / `-p` / `--print`, `helm sessions [list|show|delete|export]`, `helm doctor`, `helm init`, `helm run`, `helm plugin add|list|remove`, `helm replay [--stats] [--timeline] [--filter] [--run-id]`, `helm eval [--json] [--concurrency]`, `--help`, `--version`.
- Helpers: `SessionStore` (`src/session-store.ts`), `computeUnifiedDiff` / `renderUnifiedDiff` (`src/diff.ts`), `expandFileMentions` (`src/mentions.ts`), `scaffoldWorkspace` (`src/init.ts`).
- Exports `startRepl(config: ReplConfig)` from `src/repl.ts`.
