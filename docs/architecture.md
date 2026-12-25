# Architecture

Helm is a TypeScript-first Agent Harness — the infrastructure layer between your LLM provider and your tools.

## System Overview

```
┌─────────────────────────────────────────────────────────────┐
│                        CLI / REPL                           │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────┐   │
│  │ Input    │  │ Output   │  │ Status   │  │ Slash    │   │
│  │ Frame    │  │ Cards    │  │ Bar      │  │ Commands │   │
│  └──────────┘  └──────────┘  └──────────┘  └──────────┘   │
│  Subcommands: repl, ask/-p, sessions, doctor, init, run,    │
│               plugin, replay, eval                          │
│  Helpers: SessionStore, diff, @file mentions, !shell        │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                       AgentLoop                             │
│  Provider/Fallback → Messages → Tool Calls → Journal Append │
│     ↑                  │           │                        │
│     └───── Retry ──────┘  Compaction / ContextBuilder/Hooks │
└─────────────────────────────────────────────────────────────┘
                              │
        ┌─────────────────────┼─────────────────────┐
        ▼                     ▼                     ▼
┌──────────────────┐  ┌──────────────────┐  ┌──────────────────┐
│ ToolRuntime      │  │ PermissionRuntime│  │ HookRuntime      │
│ • 8 file tools   │  │ • deny-first     │  │ • 8 events       │
│ • bash + safety  │  │ • risk policy    │  │ • TrustRegistry  │
│ • 3 git tools    │  │ • TTY approval   │  │ • JSON stdin/out │
│ • 2 task tools   │  │   [y/N/a]        │  └──────────────────┘
│ • web_fetch      │  └──────────────────┘
│ • subagent       │
│ • MCP & plugins  │
└──────────────────┘
```

## Data Flow

1. **User Input** → REPL handles slash commands, `!command` shell escapes, or `@file[:start-end]`/`@dir/` mention expansion, runs `user:prompt` hooks, creates a prompt checkpoint, and invokes `AgentLoop.run()`.
2. **Context & Compaction** → `ContextBuilder` estimates tokens against `TokenBudget`; `Compaction` compacts history when thresholds are reached.
3. **Provider Call** → `Provider.send()` (optionally wrapped in `FallbackProvider`) calls the LLM with retries & `StreamingBus` deltas; `onProviderResponse` updates telemetry, incremental `UsageTracker`, and budget enforcement.
4. **Permission Check & Approval** → `ToolRuntime.checkPermission()` enforces deny-first rules and `PermissionPolicy`, invoking the interactive TTY `ApprovalHandler` (`[y/N/a]`) when no explicit policy applies.
5. **Hooks & Telemetry** → `pre:tool` and `post:tool` hooks run around tool execution (with clean `rawOutput` passed to `post:tool`); `onToolStart` / `onToolComplete` track W3C trace spans, pre-edit checkpoint snapshots (`write`, `edit`, `multi_edit`, `delete_file`), colorized unified diff previews, and matching memory rules.
6. **Tool Execution** → sandboxed file/git/task tools, `bash`, `web_fetch`, subagents, MCP tools, or plugin tools run with `AbortSignal` (with optional concurrent execution of `LOW`-risk tools).
7. **Journal, Sessions & Replay** → all 32 `RunEvent` types are appended to the JSONL journal for inspection via `@helm/replay` (`helm replay --timeline`); conversations persist via `SessionStore` for `--continue` / `--resume` / `helm sessions`.
8. **Auto-Memory** → post-turn triggers write learned facts to `.helm/memory/auto.md` when enabled.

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
 ├── usage (depends on core)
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
