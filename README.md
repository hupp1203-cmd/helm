# Helm

A TypeScript-first Agent Harness for building AI coding assistants.

Helm provides the infrastructure layer between your LLM provider and your tools — agent loop, tool runtime, bash & workspace-guarded file tools, permission control, eval harness, replay, MCP, plugins, skills, prompts, hooks, telemetry, usage budgets, cross-session memory, and checkpoints.

## Features

- 🔄 **Agent Loop** — multi-turn conversation with provider abstraction, retries, cancellation, and optional parallel read-only tool execution
- 🛠️ **Tool Runtime** — 6 workspace-guarded file tools (`read`, `write`, `edit`, `ls`, `glob`, `grep`), `bash` tool with safety checks, and optional subagents
- 🔒 **Permission System** — deny-first allow/deny rules, risk thresholds, non-interactive modes, and interactive TTY approval prompts (`[y/N/a]`)
- 📊 **Eval Harness** — automated agent behavior evaluation (`@helm/eval` & `helm eval`)
- 🔁 **Replay System** — replay and summarize JSONL journals (`@helm/replay` & `helm replay`)
- ⏱️ **Cancellation & Timeout** — AbortSignal integration and wall-clock caps
- 🔄 **Retry & Error Taxonomy** — classified `HelmError` errors with exponential backoff
- 🔌 **MCP Client** — stdio, SSE, and Streamable HTTP MCP server integration
- 🧩 **Plugin System** — load, install, list, and uninstall plugins
- 🎯 **Skills System** — slash commands with built-in and user skills
- 📡 **Streaming** — real-time token streaming via `StreamingBus`
- 📝 **Prompt Management** — template engine with layered variables and output styles
- 🪝 **Lifecycle Hooks** — 8 lifecycle events with trust registry
- 📈 **Observability** — env-configured telemetry, metrics, W3C traces, structured logs
- 💰 **Usage & Budget** — per-model token costing and session/daily/monthly budgets
- 🧠 **Cross-session Memory** — persistent instructions, auto-memory, and glob-scoped rules
- 📸 **Checkpoint & Rewind** — pre-edit snapshots (incl. binary & new files), workspace-safe restore, git checkpoints, and range summarization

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

# Start interactive REPL with DeepSeek
DEEPSEEK_API_KEY=sk-... pnpm repl:deepseek
```

## Project Structure

```
helm/
├── packages/
│   ├── core/              # RunEvent (32 types), JsonlJournal, Provider, Tool, Permission, TokenBudget, StreamingBus, HelmError
│   ├── runtime/           # AgentLoop, ToolRuntime, FileTools (6 incl. grep), BashTool, SubagentRuntime, Compaction
│   ├── cli/               # Interactive REPL, batch runner, plugin/replay/eval subcommands, TUI helpers
│   ├── eval/              # EvalRunner and assertion suite
│   ├── replay/            # Journal reader, replayEvents, computeStats
│   ├── mcp/               # MCP client & registry (stdio, SSE, Streamable HTTP)
│   ├── plugin/            # PluginLoader, manifest validation, installer
│   ├── skill/             # SkillRegistry, built-in skills, user skill loader
│   ├── prompt/            # PromptBuilder, template engine, variable registry
│   ├── hooks/             # HookRuntime, matcher, executor, trust registry
│   ├── telemetry/         # TelemetryManager, console/file/noop exporters
│   ├── usage/             # UsageTracker, pricing, budget checks, UsageStorage
│   ├── memory/            # MemoryStore, auto-memory triggers, glob rules
│   ├── checkpoint/        # CheckpointManager, CheckpointStore, git checkpoints
│   └── provider-deepseek/ # OpenAICompatibleProvider & OpenAITokenCounter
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

# Scripted batch mode
helm run <tools.json> <script.jsonl> <perms.json> [runId] [flags]

# Plugin management
helm plugin add <npm-package>
helm plugin list
helm plugin remove <name>

# Journal replay and stats
helm replay <journal.jsonl> [--stats] [--json] [--filter=<type>]

# Evaluation suite runner
helm eval <suite.json> [--json]
```

### Key REPL Flags

```bash
# Provider & model configuration
pnpm repl --provider=deepseek --model=deepseek-v4-flash --api-key=YOUR_KEY
pnpm repl --provider=deepseek --base-url=https://your-openai-compat-endpoint/v1

# Tools, subagents, permissions, theme
pnpm repl --subagent --subagent-max-depth=3
pnpm repl --no-bash
pnpm repl --theme=high-contrast   # dark | light | high-contrast | no-color
pnpm repl --non-interactive=auto-approve

# MCP servers (stdio flag or stdio/HTTP JSON config)
pnpm repl --mcp-server=calc="npx @modelcontextprotocol/server-calc"
pnpm repl --mcp-config=mcp.json

# Budgets, compaction, and feature toggles
pnpm repl --compaction=summarize --token-budget=100000
pnpm repl --budget-session=1.00 --budget-daily=5.00 --budget-warning=0.8
pnpm repl --no-checkpoint --no-memory --no-telemetry
```

### REPL Slash Commands

| Command | Description |
|---------|-------------|
| `/help` | List all skills and REPL commands |
| `/tools` | List registered tools |
| `/mode <interactive\|auto-approve\|auto-deny\|risk-threshold>` | Switch permission mode live |
| `/theme [dark\|light\|high-contrast\|no-color]` | Switch UI theme live |
| `/compact [truncate\|summarize]` | Compact conversation history |
| `/expand` | Print full text of the last collapsed tool output |
| `/rewind [id] [1-6\|action]` | Rewind files/conversation or summarize range |
| `/checkpoint [list\|restore <id> [action]\|git [stash\|commit] [msg]\|clean]` | Manage checkpoints |
| `/hooks [trust <cmd>\|untrust <cmd>]` | Inspect hooks or manage command trust |
| `/memory [list\|show\|search <q>\|clear\|export\|import]` | Manage persistent memory |
| `/usage` | Show session and daily token/cost usage |
| `/stats` | Show session and streaming statistics |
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
- [Providers](./docs/providers.md) — OpenAI-compatible and custom providers
- [Tools](./docs/tools.md) — built-in file tools, bash tool, permissions, and `WorkspaceGuard`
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
