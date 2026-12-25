# Tools

Tools are the primary way agents inspect and modify the workspace.

## Interface

```typescript
interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  riskLevel?: RiskLevel;
  execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
}
```

## Built-in File Tools (8 Tools)

`registerFileTools(toolRuntime, workspaceRoot)` registers 8 workspace-guarded tools and returns the `WorkspaceGuard`:

| Tool | Risk | Description |
|------|------|-------------|
| `read` | `LOW` | Read file contents with optional offset/limit (capped by `MAX_READ_BYTES`) |
| `write` | `HIGH` | Create or overwrite a file |
| `edit` | `HIGH` | Find and replace text in a file (supports optional `replaceAll?: boolean`, default `false`) |
| `multi_edit` | `HIGH` | Apply multiple edits atomically in memory before renaming into place |
| `delete_file` | `HIGH` | Safely delete a file, symlink, or empty/recursive directory inside the workspace |
| `ls` | `LOW` | List directory contents |
| `glob` | `LOW` | Find files matching a glob pattern |
| `grep` | `LOW` | Search file contents with regex or literal pattern |

## Built-in Bash Tool

`registerBashTool(toolRuntime, workspaceRoot)` registers the `bash` tool (enabled by default in the REPL and `ask`; disable with `--no-bash`). Commands are validated by `BashSafety` and executed with timeout and `AbortSignal` support.

`BashSafety` enforces an allowlist of safe read-only and development CLI commands (including `git`, `ls`, `cat`, `head`, `tail`, `find`, `rg`, `grep`, `wc`, `sort`, `uniq`, `pwd`, `dirname`, `basename`, `stat`, `diff`, `tr`, `cut`, `node`, `npm`, `npx`, `pnpm`, `yarn`, `tsc`, `tsx`, `vitest`, `jest`, `mocha`, `eslint`, `prettier`, and validated `chmod`):
- **Safe `chmod` validation** — permits non-destructive modes such as `+x`, `u+x`, `a+x`, `755`, `644`, and `600` on in-workspace targets, while strictly blocking world-writable modes (`777`, `666`, `o+w`, `a+w`, `+w`, `o=u`), SUID/SGID/sticky bits (`u+s`, `g+s`, `4xxx`/`2xxx`/`6xxx`/`1xxx`), `--reference`, and outside-workspace paths or symlinks.
- **Strictly blocked** — `sudo`, `rm -rf`, `curl | sh`, `python3`, `node -e`, `tsx -e`/`--eval`/`-p`/`--print`, and shell-escape patterns remain blocked.

## Built-in Git Tools (3 Tools)

`registerGitTools(toolRuntime, workspaceRoot, guard?)` registers 3 read-only tools backed by `execFile("git", ...)` (disable with `--no-git`), including safe handling of unborn-HEAD / commitless repositories:

| Tool | Risk | Description |
|------|------|-------------|
| `git_status` | `LOW` | Branch (strips unborn `No commits yet on ...` prefix), ahead/behind counts, staged, unstaged, and untracked files |
| `git_diff` | `LOW` | Working tree or staged diff (optional `WorkspaceGuard`-validated `filePath`, 64KB cap) |
| `git_log` | `LOW` | Recent commit history (up to 50 commits, optional `filePath`; returns `{ commits: [] }` on commitless repos) |

## Built-in Task Tools (2 Tools)

`registerTaskTools(toolRuntime, store?)` registers session checklist tools and returns the `TaskStore`:

| Tool | Risk | Description |
|------|------|-------------|
| `todo_write` | `LOW` | Replace the session task checklist (`pending`, `in_progress`, `completed`, `cancelled`) |
| `todo_read` | `LOW` | Read the current task checklist and summary counts |

## Built-in Web Fetch Tool

`registerWebFetchTool(toolRuntime, opts?)` registers `web_fetch` (`MEDIUM`, disable with `--no-web-fetch`) with SSRF host/IP blocking (`isBlockedUrl`, incl. trailing DNS root dots such as `localhost.` and multicast/reserved IPs), manual redirect checks (up to 5 hops), streaming 200KB response capping, and HTML-to-text conversion (`htmlToText`).

## Tool Output Capping

`AgentLoopOptions.maxToolOutputChars` (default `64_000`; pass `Infinity` to disable) truncates oversized tool outputs with a clear footer before committing them to the journal and conversation history, while preserving the full `rawOutput` for `post:tool` hooks.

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

## Permission & Interactive Approval

`PermissionRuntime` is deny-first. In interactive TTY sessions without an explicit `--non-interactive` policy, `ToolRuntime.setApprovalHandler(...)` prompts the user (`[y/N/a(lways)]`) before running mutating or external tools (`write`, `edit`, `multi_edit`, `delete_file`, `bash`, `web_fetch`, MCP, or plugin tools). Read-only built-in tools (`read`, `ls`, `glob`, `grep`, `git_status`, `git_diff`, `git_log`, `todo_read`, `todo_write`) are auto-allowed when no `--perms` file is supplied.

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
