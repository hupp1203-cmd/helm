# Tools

Tools are the primary way agents inspect and modify the workspace.

## Interface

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

## Built-in File Tools (9 Tools)

`registerFileTools(toolRuntime, workspaceRoot)` registers 9 workspace-guarded tools and returns the `WorkspaceGuard`:

| Tool | Risk | Description |
|------|------|-------------|
| `read` | `LOW` | Read file contents with optional `offset`/`limit` and `withLineNumbers?: boolean` (`1: ...`, default `false`, capped by `MAX_READ_BYTES`) |
| `write` | `HIGH` | Create or overwrite a file |
| `edit` | `HIGH` | Find and replace text in a file (`replaceAll?: boolean`, default `false`); appends closest whitespace-normalized/fuzzy match line hint on miss |
| `multi_edit` | `HIGH` | Apply multiple edits atomically in memory before renaming into place |
| `apply_patch` | `HIGH` | Atomically apply unified diffs (`--- a/...`, `+++ b/...`, `@@ ... @@`; modify, create from `/dev/null`, delete to `/dev/null`; LF & CRLF) across one or more workspace-guarded files, validating all hunks and paths before writing to disk |
| `delete_file` | `HIGH` | Safely delete a file, symlink, or empty/recursive directory inside the workspace |
| `ls` | `LOW` | List directory contents |
| `glob` | `LOW` | Find files using a ReDoS-proof O(N*M) DP matcher (`matchGlob` + `{a,b}` `expandBraces`); respects root `.gitignore` by default (`includeIgnored: true` to override) |
| `grep` | `LOW` | Search file contents with regex or literal pattern; supports `contextLines` (`0..5`), `filesOnly` (deduplicated paths + match counts), and `.gitignore` filtering |

## Built-in Bash & Background Shell Tools

`registerBashTool(toolRuntime, workspaceRoot, bgManager?)` registers the `bash` tool (enabled by default in the REPL and `ask`; disable with `--no-bash`). Commands are validated by `BashSafety`, stream decoded `stdout`/`stderr` chunks in real time via `ToolExecutionContext.onOutput` (emitting `tool_output_delta` on `StreamingBus`, up to the 256KB output cap; disable TTY preview with `--no-tool-stream`), return JSON including `timedOut: boolean`, and harden timeout/abort cleanup via detached process-group `SIGTERM → SIGKILL`, stream destruction, and force-settle against stdio-inheriting grandchildren.

When a `BackgroundTaskManager` is supplied and `registerBackgroundTools(toolRuntime, bgManager)` is called:

| Tool | Risk | Description |
|------|------|-------------|
| `bash` (`background: true`) | `HIGH` | Runs full `WorkspaceGuard` + `BashSafety` checks, then spawns a detached background task (`bg-1`, `bg-2`, ...) with 256KB stdout/stderr ring buffers |
| `bash_output` | `LOW` | Read output/status of a background task (`{ taskId, tailLines?, waitMs? }`); supports optional wait with `AbortSignal` cleanup |
| `bash_kill` | `HIGH` | Terminate a running background task cleanly (`SIGTERM → SIGKILL` process group) |

`BackgroundTaskManager` also exposes `start()`, `get()`, `list()`, `runningCount()`, `getOutput()`, `kill()`, and `killAll()` (invoked automatically on REPL shutdown).

`BashSafety` enforces an allowlist of safe read-only and development CLI commands (including `git`, `ls`, `cat`, `head`, `tail`, `find`, `rg`, `grep`, `wc`, `sort`, `uniq`, `pwd`, `dirname`, `basename`, `stat`, `diff`, `tr`, `cut`, `node`, `npm`, `npx`, `pnpm`, `yarn`, `tsc`, `tsx`, `vitest`, `jest`, `mocha`, `eslint`, `prettier`, and validated `chmod`):
- **Safe `chmod` validation** — permits non-destructive modes such as `+x`, `u+x`, `a+x`, `755`, `644`, and `600` on in-workspace targets, while strictly blocking world-writable modes (`777`, `666`, `o+w`, `a+w`, `+w`, `o=u`), SUID/SGID/sticky bits (`u+s`, `g+s`, `4xxx`/`2xxx`/`6xxx`/`1xxx`), `--reference`, and outside-workspace paths or symlinks.
- **Strictly blocked** — `sudo`, `rm -rf`, `curl | sh`, `python3`, `node -e`, `tsx -e`/`--eval`/`-p`/`--print`, and shell-escape patterns remain blocked.

## Built-in Git Tools (6 Tools)

`registerGitTools(toolRuntime, workspaceRoot, guard?)` registers 6 tools backed by `execFile("git", ...)` (no shell; disable with `--no-git`), including safe handling of unborn-HEAD / commitless repositories:

| Tool | Risk | Description |
|------|------|-------------|
| `git_status` | `LOW` | Branch (strips unborn `No commits yet on ...` prefix), ahead/behind counts, staged, unstaged, and untracked files |
| `git_diff` | `LOW` | Working tree or staged diff (optional `WorkspaceGuard`-validated `filePath`, 64KB cap) |
| `git_log` | `LOW` | Recent commit history (up to 50 commits, optional `filePath`; returns `{ commits: [] }` on commitless repos) |
| `git_branch` | `MEDIUM` | List, create, or checkout branches (`{ action?: "list" \| "create" \| "checkout", name?, startPoint? }`); enforces strict `validateBranchName()` (no leading `-`, `..`, spaces, control chars, `~^:?*[\`, or `.lock`; never `-D`/`-f`) |
| `git_stage` | `MEDIUM` | Stage workspace-validated paths (`{ paths?, all?, allowSensitive? }`); blocks sensitive files via `isSensitivePath()` (`.env`/`.env.*` except `.env.example`/`.env.sample`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`, `credentials.json`, `*secret*`) unless `allowSensitive: true` |
| `git_commit` | `HIGH` | Commit staged changes (`{ message, allowSensitive? }`); rejects empty messages, inspects `git diff --cached --name-only` against `isSensitivePath()`, and never passes `--no-verify` |

## Built-in Task Tools (2 Tools)

`registerTaskTools(toolRuntime, store?)` registers session checklist tools and returns the `TaskStore`:

| Tool | Risk | Description |
|------|------|-------------|
| `todo_write` | `LOW` | Replace the session task checklist (`pending`, `in_progress`, `completed`, `cancelled`) |
| `todo_read` | `LOW` | Read the current task checklist and summary counts |

## Built-in Web Fetch Tool

`registerWebFetchTool(toolRuntime, opts?: WebFetchToolOptions)` registers `web_fetch` (`MEDIUM`, disable with `--no-web-fetch`) with:
- **URL & per-hop DNS SSRF blocking**: `isBlockedUrl` (including trailing DNS root dots such as `localhost.` and multicast/reserved IPs) plus DNS resolution (`resolveDns?: boolean`, defaulting ON whenever `opts.fetcher === undefined` or `opts.dnsLookup` is supplied; injectable `dnsLookup?: (hostname: string) => Promise<string[]>` defaulting to `dns.promises.lookup(hostname, { all: true })`). Every initial fetch, 3xx redirect target, and differing `response.url` resolves all A/AAAA records and blocks if ANY resolved IP is private/loopback/link-local/multicast/reserved/IPv4-mapped/zone-scoped or if DNS lookup fails.
- **Safe redirect & response handling**: manual redirect checks (up to 5 hops) always canceling 3xx response bodies (`response.body?.cancel()`) so sockets never leak, streaming 200KB response capping, and HTML-to-text conversion (`htmlToText`).

## Subagent Tool (`spawn_subagent`)

When `--subagent` is enabled (or `createSubagentTool(runtime, parentRunId, depth)` is registered), `SubagentRuntime` supports:
- **Live event observation & stream isolation**: `SubagentRuntimeOptions.onEvent` receives child `RunEvent`s (isolated in `try/catch`); in the REPL and `ask`, active child subagents (`activeSubagents`) mute child `text_delta`/`thinking_delta`/`turn_start` on `StreamingBus` while `handleSubagentEvent` renders indented spawn, child tool result (`↳ [<childRunId>]`), and completion progress lines without leaking raw child output or colliding with parent tool state.
- **Per-run & per-call caps**: `timeoutMs` (`--subagent-timeout=<ms>`) and `maxCostUsd` (`--subagent-max-cost=<usd>`) on `SubagentRuntimeOptions` and `spawn_subagent` arguments (call-level limits are clamped to never exceed runtime caps).
- **Direct-child metrics & cost rollup**: `subagent:complete` and `SubagentResult` report `turns`, `durationMs`, `inputTokens`, `outputTokens`, `costUsd`, `timedOut`, and `budgetExceeded` filtered strictly by `ev.runId === childRunId` (zero nested double-counting), and CLI wires parent `usageTracker` via `resolveUsageMeta` for exact 1:1 `/usage` vs `helm replay --stats` parity.

## Tool Timeouts & Output Capping

- **Per-tool timeout guard**: `ToolRuntime` accepts `defaultTimeoutMs` via constructor options or `setDefaultTimeout(ms)` (and per-call `execute(..., { timeoutMs, onOutput })`, exposed via CLI `--tool-timeout=<ms>`). Hung tools abort cleanly via a linked `AbortController` and return `Error: tool "<name>" timed out after Nms` without leaking timers or listeners.
- **Tool output capping**: `AgentLoopOptions.maxToolOutputChars` (default `64_000`; pass `Infinity` to disable) truncates oversized tool outputs with a clear footer before committing them to the journal and conversation history, while preserving the full `rawOutput` for `post:tool` hooks.

## Custom Tools

```typescript
import { ToolRuntime } from '@helm/runtime';
import { RiskLevel } from '@helm/core';

const toolRuntime = new ToolRuntime();

toolRuntime.register({
  name: 'greet',
  description: 'Greet someone by name',
  riskLevel: RiskLevel.LOW,
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Name to greet' },
    },
    required: ['name'],
  },
  async execute(args) {
    return `Hello, ${String(args.name)}!`;
  },
});
```

## Risk Levels

`RiskLevel` is a string enum:

```typescript
enum RiskLevel {
  LOW = "LOW",
  MEDIUM = "MEDIUM",
  HIGH = "HIGH",
  CRITICAL = "CRITICAL",
}
```

## Permission, Plan Mode & Interactive Approval

`PermissionRuntime` is deny-first. In interactive TTY sessions without an explicit `--non-interactive` policy, `ToolRuntime.setApprovalHandler(...)` displays a colorized pre-approval unified diff preview for `write`, `edit`, `multi_edit`, and `apply_patch` and prompts the user (`[y/N/a(lways)/d(iff)]`, where `d` prints the full diff and re-prompts) before running mutating or external tools (`write`, `edit`, `multi_edit`, `apply_patch`, `delete_file`, `bash`, `bash_kill`, `git_branch`, `git_stage`, `git_commit`, `web_fetch`, MCP, or plugin tools). Read-only built-in tools (`read`, `ls`, `glob`, `grep`, `git_status`, `git_diff`, `git_log`, `todo_read`, `todo_write`, `bash_output`) are auto-allowed when no `--perms` file is supplied.

When `AgentLoopOptions.planMode` is `true` (toggled live in the REPL via `/plan on|off` or `agentLoop.setPlanMode(true)`), `AgentLoop` blocks every tool with `riskLevel !== RiskLevel.LOW` before execution, returns `Error: blocked by plan mode — read-only tools only while plan mode is active`, and journals `permission:denied` with `reason: "plan mode"`.

```typescript
import { PermissionRuntime, ToolRuntime } from '@helm/runtime';
import { RiskLevel } from '@helm/core';

const permRuntime = new PermissionRuntime();
permRuntime.allow({
  pattern: 'read',
  riskLevel: RiskLevel.LOW,
  description: 'Allow reading files',
});
permRuntime.deny({
  pattern: 'rm',
  riskLevel: RiskLevel.CRITICAL,
  description: 'Deny rm tool',
});

const toolRuntime = new ToolRuntime(permRuntime);
toolRuntime.setApprovalHandler(async ({ toolName, riskLevel, reason }) => {
  console.log(`Approve ${toolName} (${riskLevel}): ${reason}`);
  return false;
});
```

## `WorkspaceGuard`

All file tools use `WorkspaceGuard.validate(filePath)` to reject null bytes, path traversal, nested symlink parent escapes (via `realpathSync` canonicalization), dangling symlinks pointing outside root, and symlink loops (`ELOOP`).

```typescript
import { WorkspaceGuard } from '@helm/runtime';

const guard = new WorkspaceGuard('/path/to/workspace');
guard.validate('src/index.ts'); // returns resolved path inside workspace
guard.validate('/etc/passwd');  // throws Error("Workspace escape blocked: ...")
```
