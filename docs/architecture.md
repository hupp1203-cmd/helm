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
│  Commands: commands/{ask,batch,inspect,admin}.ts + repl-*   │
│  Subcommands: repl, ask/-p, sessions, doctor, init, run,    │
│               plugin, replay (--export=md|html), eval       │
│  Helpers: SessionStore, diff, @file mentions, !shell, /bg   │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                       AgentLoop                             │
│  OpenAI / Anthropic / Fallback → Messages → Tools → Journal │
│     ↑                            │          │               │
│     └───── Retry ────────────────┘ Compaction/PlanMode/Hooks│
└─────────────────────────────────────────────────────────────┘
                              │
        ┌─────────────────────┼─────────────────────┐
        ▼                     ▼                     ▼
┌──────────────────┐  ┌──────────────────┐  ┌──────────────────┐
│ ToolRuntime      │  │ PermissionRuntime│  │ HookRuntime      │
│ • timeout guard  │  │ • deny-first     │  │ • 8 events       │
│ • 9 file tools   │  │ • risk policy    │  │ • TrustRegistry  │
│   (+apply_patch) │  │ • /plan mode     │  │ • JSON stdin/out │
│ • bash + bg mgr  │  │ • TTY approval   │  └──────────────────┘
│ • 3 git tools    │  │   [y/N/a]        │
│ • 2 task tools   │  └──────────────────┘
│ • web_fetch      │
│ • subagent       │
│ • MCP & plugins  │
└──────────────────┘
```

## Data Flow

1. **User Input** → Modular REPL (`repl-commands.ts`, `repl-turn.ts`, `repl-menu.ts`, `repl-ui.ts`) handles slash commands (including `/plan`, `/bg`, `/cost`, `/retry`), `!command` shell escapes, or `@file[:start-end]`/`@dir/` mention expansion, snapshots pre-turn history for `/retry`, runs `user:prompt` hooks, creates a prompt checkpoint, and invokes `AgentLoop.run()`.
2. **Context & Compaction** → `ContextBuilder` estimates tokens against `TokenBudget` (`budgetMode: "context-window"` updates current context size via `setUsed()` and compacts at `warnThreshold`, or `"cumulative"` tracks total tokens); `Compaction` compresses history while preserving tool call/result pairing.
3. **Provider Call** → `Provider.send()` (`OpenAICompatibleProvider` with `stream_options` fallback / `stream: false` / `reasoningEffort`, zero-dep native `AnthropicProvider` with prompt caching & `thinkingSignature` round-trips, or `FallbackProvider`) calls the LLM with retries & `StreamingBus` text/thinking deltas; `AgentLoop` handles `finishReason === "length"` truncation, invokes `resolveUsageMeta` to emit one authoritative per-turn `usage:record` (forwarding `cache_creation_tokens` and incremental `costUsd` via `UsageTracker`), and runs `onProviderResponse` for telemetry & budget checks.
4. **Plan Mode, Permission Check & Approval** → When `planMode` is active, `AgentLoop` blocks any tool with `riskLevel !== RiskLevel.LOW` and journals `permission:denied` (`reason: "plan mode"`). Otherwise `ToolRuntime.checkPermission()` enforces deny-first rules and `PermissionPolicy`, invoking the interactive TTY `ApprovalHandler` (`[y/N/a]`) when no explicit policy applies.
5. **Hooks & Telemetry** → `pre:tool` and `post:tool` hooks run around tool execution (with clean `rawOutput` passed to `post:tool` and `maxToolOutputChars` capping committed output); `onToolStart` / `onToolComplete` track W3C trace spans, `WorkspaceGuard`-validated pre-edit checkpoint snapshots (`write`, `edit`, `multi_edit`, multi-file `apply_patch`, `delete_file`), colorized unified diff previews, and matching memory rules.
6. **Tool Execution** → `ToolRuntime` executes sandboxed file/git/task tools, `bash` (with `BashSafety`, `timedOut` reporting, and `BackgroundTaskManager` for detached `background: true`, `bash_output`, `bash_kill`), `web_fetch`, subagents, MCP tools, or plugin tools under `AbortSignal` and optional per-tool timeouts (`defaultTimeoutMs` / `--tool-timeout`, with optional concurrent execution of `LOW`-risk tools).
7. **Journal, Sessions & Replay** → all 32 `RunEvent` types are appended to `JsonlJournal` (with durable `flush()` / `datasync()`) for inspection via `@helm/replay` (`helm replay --timeline`, per-tool latency metrics, and `--export=md|html` reports); conversations persist via `SessionStore` for `--continue` / `--resume` / `helm sessions`.
8. **Auto-Memory** → post-turn triggers write deduplicated learned facts to `.helm/memory/auto.md` when enabled.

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
