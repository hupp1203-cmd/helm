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

## Built-in File Tools (6 Tools)

`registerFileTools(toolRuntime, workspaceRoot)` registers 6 workspace-guarded tools:

| Tool | Risk | Description |
|------|------|-------------|
| `read` | `LOW` | Read file contents with optional offset/limit |
| `write` | `HIGH` | Create or overwrite a file |
| `edit` | `HIGH` | Find and replace text in a file |
| `ls` | `LOW` | List directory contents |
| `glob` | `LOW` | Find files matching a glob pattern |
| `grep` | `LOW` | Search file contents with regex or literal pattern |

## Built-in Bash Tool

`registerBashTool(toolRuntime, workspaceRoot, opts?)` registers the `bash` tool (enabled by default in the REPL; disable with `--no-bash`). Commands are validated by `BashSafety` and executed with timeout and `AbortSignal` support.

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

`PermissionRuntime` is deny-first. In interactive TTY sessions without an explicit `--non-interactive` policy, `ToolRuntime.setApprovalHandler(...)` prompts the user (`[y/N/a(lways)]`) before running mutating tools (`write`, `edit`, `bash`), MCP tools, or plugin tools. Read-only built-in tools (`read`, `ls`, `glob`, `grep`) are auto-allowed when no `--perms` file is supplied.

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

All file tools use `WorkspaceGuard.validate(filePath)` to block path traversal, symlink escapes outside the workspace root, dangling symlinks pointing outside root, and symlink loops (`ELOOP`).

```typescript
import { WorkspaceGuard } from '@helm/runtime';

const guard = new WorkspaceGuard('/path/to/workspace');
guard.validate('src/index.ts'); // returns resolved path inside workspace
guard.validate('/etc/passwd');  // throws Error("Workspace escape blocked: ...")
```
