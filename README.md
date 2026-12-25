# Helm

A TypeScript-first Agent Harness for building AI coding assistants.

Helm provides the infrastructure layer between your LLM provider and your tools — agent loop, tool runtime, bash & workspace-guarded file tools, permission control, eval harness, replay, MCP, plugins, skills, prompts, hooks, telemetry, usage budgets, cross-session memory, and checkpoints.

## Features

- 🔄 **Agent Loop** — multi-turn conversation with provider abstraction, `FallbackProvider` failover, retries, cancellation, `context-window` token budgeting, `finishReason === "length"` truncation detection, live read-only `planMode`, `thinkingSignature` preservation, and parallel read-only tool execution
- 🛠️ **Tool Runtime** — 9 workspace-guarded file tools (`read` w/ `withLineNumbers`, `write`, `edit` w/ `replaceAll` & fuzzy closest-match hint, `multi_edit`, atomic multi-file `apply_patch`, `delete_file`, `ls`, ReDoS-proof DP `glob` + `.gitignore`, `grep` w/ `contextLines` & `filesOnly`), `bash` tool with `BashSafety` checks, `timedOut` reporting & detached background tasks (`background: true`, `bash_output`, `bash_kill`), per-tool timeout guard (`--tool-timeout`), 3 git tools (`git_status`, `git_diff`, `git_log`), 2 task tools (`todo_write`, `todo_read`), SSRF-safe `web_fetch`, and optional subagents
- 🔒 **Permission System** — deny-first allow/deny rules, risk thresholds, read-only `/plan` mode, non-interactive modes, and interactive TTY approval prompts (`[y/N/a]`)
- 🌐 **Multi-Provider Presets (Dual Protocol)** — 9 presets spanning OpenAI-compatible Chat Completions (`deepseek`, `openai`, `openrouter`, `ollama`, `groq`, `cloudbase`, `custom`) and zero-dependency native Anthropic Messages API (`anthropic`, `cloudbase-anthropic` with prompt caching & extended thinking), automatic `[1m]`/`[200k]` model suffix normalization & context-window sizing, `stream_options` fallback, `--no-stream`, `--reasoning-effort`, `FallbackProvider` failover, and live `/model` & `/max-tokens` switching
- 💾 **Session Persistence** — automatic session save/resume (`--continue` / `--resume` / `helm sessions`) and Markdown/JSON export
- 📊 **Eval Harness** — automated agent behavior evaluation supporting both `ScriptedProvider` and live/custom `Provider`, `tool:count`, `tool:sequence`, `tool:denied`, `turns:max`, `tokens:max`, `cost:max`, `no:truncation` assertions, bounded concurrent `runSuite`, and Markdown tables (`@helm/eval` & `helm eval --markdown`)
- 🔁 **Replay System** — replay, filter, deduplicate usage records, compute per-tool latency percentiles (`avg`/`p50`/`p95`/`max` + errors), render timelines, and export self-contained Markdown or XSS-safe HTML5 reports (`@helm/replay` & `helm replay --export=md|html`)
- ⏱️ **Cancellation & Timeout** — AbortSignal integration, wall-clock caps, and per-tool execution timeouts (`--tool-timeout=<ms>`)
- 🔄 **Retry & Error Taxonomy** — classified `HelmError` errors with exponential backoff
- 🔌 **MCP Client** — stdio, SSE, and Streamable HTTP MCP server integration
- 🧩 **Plugin System** — load, install, list, and uninstall plugins
- 🎯 **Skills System** — slash commands with built-in (including `/cost`), JS/TS, and Markdown YAML-frontmatter user skills
- 📡 **Streaming** — real-time text & thinking streaming via `StreamingBus` (or `--no-stream` non-streaming mode)
- 📝 **Prompt Management** — single-pass template engine with layered variables and output styles
- 🪝 **Lifecycle Hooks** — 8 lifecycle events with trust registry
- 📈 **Observability** — env-configured telemetry, metrics, W3C traces, structured logs
- 💰 **Usage & Budget** — per-model token costing (incl. `anthropic`, `cloudbase-anthropic`, `cloudbase`/`hy4-flash`/`hy4.1-flash`, `openrouter`, `openai` `o3`/`o4-mini`, `groq`, zero-cost `ollama`/`scripted`, cache-write pricing, `[1m]` suffix stripping, incremental per-turn cost), `/cost` breakdown & cache savings, and session/daily/monthly budgets
- 🧠 **Cross-session Memory** — persistent instructions, deduplicated auto-memory, and ReDoS-safe glob-scoped rules
- 📸 **Checkpoint & Rewind** — pre-edit snapshots (incl. binary, new files, `multi_edit`, multi-file `apply_patch`, `delete_file`, POSIX `mode`), symlink-safe restore, colorized unified diff previews, git checkpoints, and range summarization

## Quick Start

```bash
# Install dependencies
pnpm install

# Build all 15 packages
pnpm build

# Type check
pnpm typecheck

# Run all tests
pnpm test

# Run all 7 runnable examples
pnpm examples

# Start interactive REPL (defaults to scripted provider, no API key required)
pnpm repl

# Start interactive REPL with DeepSeek or Anthropic
DEEPSEEK_API_KEY=sk-... pnpm repl:deepseek
ANTHROPIC_API_KEY=sk-ant-... pnpm repl --provider=anthropic --model=claude-sonnet-4-5
```

## Project Structure

```
helm/
├── packages/
│   ├── core/              # RunEvent (32 types), JsonlJournal (with flush/isOpen/getPath), Provider, Tool, Permission, TokenBudget, StreamingBus, HelmError
│   ├── runtime/           # AgentLoop (planMode, thinkingSignature), ToolRuntime (timeout guard), FileTools (9 incl. apply_patch), BashTool & BackgroundTaskManager (bash_output/bash_kill), GitTools (3), TaskTools (2), WebFetchTool, FallbackProvider, SubagentRuntime, Compaction
│   ├── cli/               # Modular CLI: thin bin/run.ts dispatcher, src/cli-config.ts, provider-factory.ts, repl-args.ts, commands/{ask,batch,inspect,admin}.ts, repl.ts + repl-{types,ui,menu,journal,commands,turn}.ts, SessionStore, diff, @file mentions, TUI helpers
│   ├── eval/              # EvalRunner (ScriptedProvider + live Provider, concurrent runSuite), assertions, formatEvalMarkdown
│   ├── replay/            # Journal reader, replayEvents, computeStats (deduped usage), computeToolMetrics (avg/p50/p95/max), filterEvents, formatTimeline, formatMarkdownReport, formatHtmlReport
│   ├── mcp/               # MCP client & registry (stdio, SSE, Streamable HTTP)
│   ├── plugin/            # PluginLoader, manifest validation, installer
│   ├── skill/             # SkillRegistry, built-in skills (incl. /cost), JS/TS & Markdown frontmatter user skill loader
│   ├── prompt/            # PromptBuilder, single-pass template engine, variable registry
│   ├── hooks/             # HookRuntime, ReDoS-safe matcher, executor, trust registry
│   ├── telemetry/         # TelemetryManager, console/file/noop exporters
│   ├── usage/             # UsageTracker (incremental costing, cache-write & formatCostBreakdown), pricing (incl. cloudbase-anthropic & Anthropic 4.5/4.1), budget checks, UsageStorage
│   ├── memory/            # MemoryStore, auto-memory triggers, DP glob rules
│   ├── checkpoint/        # CheckpointManager, CheckpointStore, git checkpoints
│   └── provider-deepseek/ # OpenAICompatibleProvider (stream_options fallback, stream: false, reasoningEffort), AnthropicProvider (zero-dep Messages API), ConfigurableProvider, OpenAITokenCounter, 9 presets
├── examples/
│   ├── basic/             # hello.ts, provider.ts, tools.ts
│   └── advanced/          # hooks.ts, memory.ts, checkpoint.ts, eval.ts
└── docs/                  # Architecture, API, and subsystem documentation
```

## CLI Subcommands

```bash
helm --help
helm --version

# Interactive REPL (default when no subcommand is given)
helm [repl] [flags]

# Headless one-shot prompt mode (also reads piped stdin)
helm ask "<prompt>" [flags]
helm -p|--print "<prompt>" [--output-format=text|json|stream-json] [--json] [flags]

# Session management
helm sessions [list|show <id>|delete <id>|export <id> [--format=md|json]] [--sessions-dir=<dir>] [--json]

# Environment & configuration diagnostics
helm doctor [--json] [--workspace=<dir>]

# Scaffold .helm/settings.json and .helm/memory/project.md
helm init [--force] [--workspace=<dir>]

# Scripted batch mode
helm run <tools.json> <script.jsonl> <perms.json> [runId] [flags]

# Plugin management
helm plugin add <npm-package>
helm plugin list
helm plugin remove <name>

# Journal replay, stats, timeline tree, and Markdown/HTML5 reports
helm replay <journal.jsonl> [--stats] [--timeline] [--export=md|html] [--output=<path>] [--json] [--filter=<type>] [--run-id=<id>]

# Evaluation suite runner (text, JSON, or Markdown table)
helm eval <suite.json> [--json] [--markdown] [--output=<path>] [--concurrency=<n>]
```

### Key REPL & Ask Flags

```bash
# Provider presets (OpenAI-compatible & native Anthropic Messages API), suffix normalization & failover
pnpm repl --provider=deepseek --model=deepseek-v4-flash --api-key=YOUR_KEY
pnpm repl --provider=anthropic --model=claude-sonnet-4-5              # native zero-dep Anthropic Messages API
pnpm repl --provider=cloudbase-anthropic --model=hy4-flash[1m]        # CloudBase Anthropic endpoint (Bearer auth)
pnpm repl --provider=cloudbase --model=hy4-flash[1m]                  # strips [1m] for API call & auto-sets 1M token budget
pnpm repl --provider=custom --base-url=https://your-openai-compat-endpoint/v1 --model=my-model
pnpm repl --provider=openai --fallback-provider=openrouter --fallback-model=anthropic/claude-sonnet-4
pnpm repl --provider=ollama --model=qwen2.5-coder
pnpm repl --provider=groq --model=llama-3.3-70b-versatile

# Output cap, streaming, reasoning effort, tool timeout, and token budget mode
pnpm repl --max-tokens=16384 --budget-mode=context-window   # defaults: max-tokens=16384, budget-mode=context-window|cumulative
pnpm repl --reasoning-effort=medium                         # low | medium | high (OpenAI-compatible reasoning models)
pnpm repl --no-stream                                       # disable SSE streaming (stream: false)
pnpm repl --tool-timeout=30000                              # per-tool execution timeout in ms
pnpm repl --show-thinking                                   # or --no-thinking (default: off)

# Sessions, retries, tools, subagents, permissions, theme
pnpm repl --continue            # or -c / --resume=<id> / --sessions-dir=<dir>
pnpm repl --retries=2 --no-parallel-tools
pnpm repl --subagent --subagent-max-depth=3
pnpm repl --no-bash --no-git --no-web-fetch
pnpm repl --theme=high-contrast   # dark | light | high-contrast | no-color
pnpm repl --non-interactive=auto-approve

# MCP servers (stdio flag or stdio/HTTP JSON config)
pnpm repl --mcp-server=calc="npx @modelcontextprotocol/server-calc"
pnpm repl --mcp-config=mcp.json

# Budgets, compaction, and feature toggles
pnpm repl --compaction=summarize --token-budget=128000
pnpm repl --budget-session=1.00 --budget-daily=5.00 --budget-warning=0.8
pnpm repl --no-checkpoint --no-memory --no-telemetry
```

### REPL Slash Commands & Input Shortcuts

| Command / Shortcut | Description |
|--------------------|-------------|
| `@path[:start-end]` / `@dir/` | Attach workspace-guarded file snippet or directory listing to prompt |
| `!<command>` | Run a quick workspace-guarded shell command without invoking the LLM |
| `/help` | List all skills and REPL commands |
| `/tools` | List registered tools |
| `/config` | Show active provider, model, base URL, `max_tokens`, tool timeout, plan mode, budget mode, and settings (API key redacted) |
| `/model [name]` | Show active provider/model or live-switch model (normalizes `[1m]`/`[200k]` suffixes and updates pricing/budget) |
| `/max-tokens [n]` | Show or live-update `max_tokens` output limit |
| `/thinking [on\|off]` | Show or toggle live reasoning/thinking display |
| `/plan [on\|off]` | Show or toggle live read-only plan mode (blocks non-`LOW` risk tools) |
| `/bg [list\|output <id> [tailLines]\|kill <id>\|kill-all]` | Inspect or terminate background shell tasks |
| `/retry` | Roll back the last user turn and re-run the last prompt |
| `/context` | Show token budget usage bar and breakdown |
| `/diff [file] [--staged]` | Show colorized git diff |
| `/tasks` | Show current session task checklist |
| `/sessions` | List saved sessions |
| `/resume <id>` | Switch to a saved session by ID or prefix |
| `/export [path.{md,json}]` | Print Markdown or export conversation to a workspace file |
| `/init [--force]` | Scaffold `.helm/settings.json` and `.helm/memory/project.md` |
| `/mode <interactive\|auto-approve\|auto-deny\|risk-threshold>` | Switch permission mode live |
| `/theme [dark\|light\|high-contrast\|no-color]` | Switch UI theme live |
| `/compact [truncate\|summarize]` | Compact conversation history |
| `/expand` | Print full text of the last collapsed tool output |
| `/rewind [id] [1-6\|action]` | Rewind files/conversation or summarize range |
| `/checkpoint [list\|restore <id> [action]\|git [stash\|commit] [msg]\|clean]` | Manage checkpoints |
| `/hooks [trust <cmd>\|untrust <cmd>]` | Inspect hooks or manage command trust |
| `/memory [list\|show\|search <q>\|clear\|export\|import]` | Manage persistent memory |
| `/usage` | Show session and daily token/cost usage |
| `/cost` | Show detailed per-component USD cost breakdown, cache hit %, and estimated cache savings |
| `/stats` | Show session info, real API token totals, and streaming character counts |
| `/plugins` | List loaded plugins |
| `/clear` | Clear conversation history |
| `/exit` (`/quit`, `/q`) | Exit REPL cleanly |

## Usage Example

```typescript
import { AgentLoop, ToolRuntime, ScriptedProvider } from '@helm/runtime';
import { JsonlJournal } from '@helm/core';

const provider = new ScriptedProvider([
  { role: 'assistant', content: 'Hello!' },
]);

const toolRuntime = new ToolRuntime();
const journal = new JsonlJournal('/tmp/run.jsonl');
await journal.open();

try {
  const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
  const result = await loop.run('run-1', 'Say hello');
  console.log(result.messages);
} finally {
  await journal.close();
}
```

## Documentation

- [Architecture](./docs/architecture.md) — system overview, data flow, and 15-package graph
- [API Reference](./docs/api.md) — public API for all 15 packages
- [Providers](./docs/providers.md) — OpenAI-compatible presets, `FallbackProvider`, and custom providers
- [Tools](./docs/tools.md) — built-in file, bash, git, task, and `web_fetch` tools, permissions, and `WorkspaceGuard`
- [Hooks](./docs/hooks.md) — lifecycle hook system, config schema, and trust registry
- [Memory](./docs/memory.md) — cross-session memory system
- [Checkpoint](./docs/checkpoint.md) — checkpoint, git checkpoint, and rewind
- [Telemetry](./docs/telemetry.md) — env-configured observability, metrics, logs, and traces

## Examples

See [examples/](./examples/) for runnable TypeScript scripts (`pnpm examples`):

- [examples/basic/](./examples/basic/) — `hello.ts`, `provider.ts`, `tools.ts`
- [examples/advanced/](./examples/advanced/) — `hooks.ts`, `memory.ts`, `checkpoint.ts`, `eval.ts`

## License

MIT
