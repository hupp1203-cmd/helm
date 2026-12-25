# Architecture

Helm is a TypeScript-first Agent Harness — the infrastructure layer between your LLM provider and your tools.

## System Overview

```
┌─────────────────────────────────────────────────────────────┐
│                   Modular CLI / REPL                        │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────┐   │
│  │ Input    │  │ Output   │  │ Status   │  │ Slash    │   │
│  │ Frame    │  │ Cards    │  │ Bar      │  │ Commands │   │
│  └──────────┘  └──────────┘  └──────────┘  └──────────┘   │
│  Modules: commands/{ask,batch,inspect,admin}.ts + repl-*    │
│           (approval, input, setup, journal, commands, turn) │
│  Subcommands: repl, ask (--schema/--subagent), sessions     │
│               (search/prune), doctor (--probe), init, run,  │
│               plugin, replay (compare), eval (--retries)    │
│  Helpers: SessionStore, diff, @path/subcmd Tab, \ multiline │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                       AgentLoop                             │
│  OpenAI / Anthropic / Fallback → Messages → Tools → Journal │
│     ↑                            │          │               │
│     └── Retry / Overflow Recov ──┘ Prune/Compact/Plan/Hooks │
└─────────────────────────────────────────────────────────────┘
                              │
        ┌─────────────────────┼─────────────────────┐
        ▼                     ▼                     ▼
┌──────────────────┐  ┌──────────────────┐  ┌──────────────────┐
│ ToolRuntime      │  │ PermissionRuntime│  │ HookRuntime      │
│ • timeout guard  │  │ • deny-first     │  │ • 8 events       │
│ • onOutput stream│  │ • risk policy    │  │ • TrustRegistry  │
│ • 9 file tools   │  │ • /plan mode     │  │ • JSON stdin/out │
│   (+apply_patch) │  │ • TTY diff prompt│  └──────────────────┘
│ • bash + bg mgr  │  │   [y/N/a/d]      │
│ • 6 git tools    │  └──────────────────┘
│ • 2 task tools   │
│ • web_fetch      │
│ • subagents+caps │
│ • MCP & plugins  │
└──────────────────┘
```

## Data Flow

1. **User Input** → Modular REPL (`repl-input.ts`, `repl-commands.ts`, `repl-turn.ts`, `repl-menu.ts`, `repl-ui.ts`) handles smart Tab completion (`@path` + slash subcommands), trailing `\` multi-line input, slash commands (`/plan`, `/bg`, `/undo`, `/retry`, `/cost`, `/history`), `!command` shell escapes, or `@file[:start-end]`/`@dir/` mention expansion, snapshots pre-turn history for `/retry`, runs `user:prompt` hooks, creates a prompt checkpoint, and invokes `AgentLoop.run()`.
2. **Context, Pruning, Compaction & Overflow Auto-Recovery** → `ContextBuilder` estimates tokens against `TokenBudget` (`budgetMode: "context-window"` updates current context size via `setUsed()` and compacts at `warnThreshold`, or `"cumulative"` tracks total tokens); `Compaction` runs fast zero-LLM stale tool-output pruning (`pruneToolOutputs`) before summarize/truncate while preserving tool call/result pairing. On provider `context_overflow` (`isContextLengthError`), `AgentLoop` compacts (with fallback tool-output pruning) up to `maxOverflowRecoveries` times and retries once without burning a network retry slot.
3. **Provider Call, Probing & Fallback Billing** → `Provider.send()` (`OpenAICompatibleProvider` with `stream_options` & `json_schema` 400 fallbacks / `context_overflow` classification / `stream: false` / `reasoningEffort` / `responseFormat` across OpenAI, DeepSeek, Google `gemini`, OpenRouter, Ollama, Groq, CloudBase, Custom; zero-dep native `AnthropicProvider` with `promptCaching` / `responseFormat` / `context_overflow` / `thinkingSignature` round-trips; or `FallbackProvider` tracking `lastUsedIndex` + `shouldFallback` + `onFallback` notices) calls the LLM with retries & `StreamingBus` text/thinking deltas; `probeProvider` powers secret-scrubbed `helm doctor --probe`; `AgentLoop` handles `finishReason === "length"` truncation, invokes `resolveUsageMeta` (forwarding `BuiltProvider.getActiveProviderMeta()` into `UsageTracker.recordTokens(tokens, override?)` so fallback turns record exact fallback provider/model/cost) to emit one authoritative per-turn `usage:record`, and runs `onProviderResponse` for telemetry & budget checks.
4. **Plan Mode, Permission Check & Diff Approval** → When `planMode` is active, `AgentLoop` blocks any tool with `riskLevel !== RiskLevel.LOW` and journals `permission:denied` (`reason: "plan mode"`). Otherwise `ToolRuntime.checkPermission()` enforces deny-first rules and `PermissionPolicy`, invoking `repl-approval.ts`'s interactive TTY `ApprovalHandler` with pre-approval colorized unified diff previews (`[y/N/a(lways)/d(iff)]`) when no explicit policy applies.
5. **Hooks & Telemetry** → `pre:tool` and `post:tool` hooks run around tool execution (with clean `rawOutput` passed to `post:tool` and `maxToolOutputChars` capping committed output); `onToolStart` / `onToolComplete` track W3C trace spans, `WorkspaceGuard`-validated pre-edit checkpoint snapshots (`write`, `edit`, `multi_edit`, multi-file `apply_patch`, `delete_file` — restorable via `/undo` or `/rewind`), colorized unified diff previews, and matching memory rules.
6. **Tool Execution, Live Streaming & Observable Subagents** → `ToolRuntime` executes sandboxed file/task tools, 6 git tools (`git_status`/`git_diff`/`git_log` + safe write tools `git_branch`/`git_stage`/`git_commit` with sensitive-file protection), `bash` (with `BashSafety`, real-time `ToolExecutionContext.onOutput` → `tool_output_delta` streaming on `StreamingBus`, `timedOut` reporting, and `BackgroundTaskManager` for detached `background: true`, `bash_output`, `bash_kill`), DNS-hardened `web_fetch` (per-hop A/AAAA SSRF checks & 3xx body cancellation), observable `SubagentRuntime` runs (live `onEvent` REPL cards with `activeSubagents` `StreamingBus` mute isolation, `timeoutMs`/`maxCostUsd` caps, and parent `usageTracker` cost rollup), MCP tools, or plugin tools under `AbortSignal` and optional per-tool timeouts (`defaultTimeoutMs` / `--tool-timeout`, with optional concurrent execution of `LOW`-risk tools).
7. **Journal, Sessions & Replay** → all 32 `RunEvent` types are appended to `JsonlJournal` (with durable `flush()` / `datasync()`) for inspection via `@helm/replay` (`helm replay --timeline` with `--filter-tool`/`--errors-only`/`--run-id`, per-tool latency metrics, zero-double-count `subagentStats` breakdown tables, `--export=md|html`, and `helm replay compare`); conversations persist via `SessionStore` (`--continue`, `--resume`, `helm sessions search/prune`).
8. **Auto-Memory** → post-turn triggers write deduplicated learned facts atomically (temp+rename) to `.helm/memory/auto.md`, while `MemoryStore.load()` guards against >1MB, binary (NUL-byte), and symlink-escaping files.

## 15-Package Dependency Graph

```
core
 ├── runtime (depends on core)
 │    ├── provider-deepseek (depends on core, runtime)
 │    └── eval (depends on core, runtime)
 ├── replay (depends on core)
 ├── mcp (depends on core)
 ├── plugin (depends on core)
 ├── hooks (depends on core)
 ├── telemetry (depends on core)
 ├── usage (no internal deps)
 ├── memory (depends on core)
 ├── checkpoint (depends on core)
 ├── prompt (depends on core)
 ├── skill (depends on core, memory)
 └── cli (depends on core, runtime, provider-deepseek, eval, replay,
          mcp, plugin, skill, prompt, hooks, telemetry, usage,
          memory, checkpoint)
```

## RunEvent Categories (32 Event Types)

- **Lifecycle**: `run:start`, `run:end`, `turn:start`, `turn:end`, `run:cancelled`
- **Messages & Tools**: `assistant:text`, `tool:call`, `tool:result`
- **Reliability**: `error`, `retry`, `compaction`
- **Permissions**: `permission:allowed`, `permission:denied`
- **Subagents**: `subagent:spawn`, `subagent:complete`
- **Extensions**: `mcp:connect`, `mcp:disconnect`, `plugin:load`, `plugin:error`, `skill:call`, `skill:error`
- **Hooks**: `hook:execute`, `hook:deny`, `hook:error`
- **Memory**: `memory:load`, `memory:write`, `memory:clear`
- **Checkpoints**: `checkpoint:create`, `checkpoint:restore`, `checkpoint:summarize`, `checkpoint:clean`
- **Usage**: `usage:record`
