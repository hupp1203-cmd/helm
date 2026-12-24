# Hooks

Lifecycle hooks let you inspect, modify, or deny agent actions via external commands.

## Hook Events (8 Events)

| Event | When |
|-------|------|
| `session:start` | When a REPL session starts |
| `session:end` | When a REPL session shuts down |
| `user:prompt` | Before processing a submitted user prompt |
| `pre:tool` | Before tool execution |
| `post:tool` | After tool execution |
| `turn:start` | At the start of each agent turn |
| `turn:end` | At the end of each agent turn |
| `error` | When an error occurs during a turn |

## `HookRuntime`

```typescript
import { HookRuntime } from '@helm/hooks';

const hookRuntime = new HookRuntime({
  projectRoot: process.cwd(),
  homeDir: process.env.HOME,
  sessionId: 'my-session',
  cwd: process.cwd(),
  bypassTrust: false,
  disabledEvents: new Set(),
  disabled: false,
});

const agg = await hookRuntime.execute('pre:tool', {
  toolName: 'write',
  toolInput: { filePath: 'src/index.ts', content: '...' },
});
```

## Config Schema (`.helm/hooks.json` / `~/.helm/hooks.json`)

Each rule uses an optional regex `matcher` string (omitted or `"*"` matches all) and an array of command `handlers`:

```json
{
  "hooks": {
    "pre:tool": [
      {
        "matcher": "^write$",
        "handlers": [
          {
            "type": "command",
            "command": "node scripts/check-write.js",
            "timeout": 5000
          }
        ]
      }
    ],
    "post:tool": [
      {
        "matcher": "^edit$",
        "handlers": [
          {
            "type": "command",
            "command": "node scripts/format.js",
            "timeout": 30000
          }
        ]
      }
    ]
  }
}
```

## Stdin / Stdout JSON Protocol

Hook commands receive a `HookInput` JSON object on `stdin`:

```json
{
  "event": "pre:tool",
  "session_id": "repl-1234",
  "tool_name": "write",
  "tool_input": { "filePath": "src/index.ts", "content": "..." },
  "cwd": "/path/to/repo",
  "timestamp": "2026-12-24T17:00:00.000Z"
}
```

And may write a `HookOutput` JSON object to `stdout`:

```json
{
  "decision": "allow",
  "reason": "Optional reason when denying",
  "modified_input": { "filePath": "src/index.ts", "content": "..." },
  "system_message": "Optional message injected into context"
}
```

Decisions: `"allow"` (default), `"modify"` (chains `modified_input` to subsequent hooks), `"deny"` (wins and short-circuits remaining hooks).

## Aggregate Result (`HookAggregateResult | null`)

`hookRuntime.execute(...)` returns `null` when disabled or no rules match, otherwise:

```typescript
interface HookAggregateResult {
  decision: 'allow' | 'deny' | 'modify';
  reason?: string;
  modifiedInput?: Record<string, unknown>;
  systemMessages: string[];
  results: HookResult[];
  hadUntrusted?: boolean;
}
```

## Trust Registry

Commands are blocked until trusted (unless `--dangerously-bypass-hook-trust` or `bypassTrust: true` is set):

```
/hooks                    # List configured rules and trust-bypass status
/hooks trust <command>    # Trust a hook command for the current workspace
/hooks untrust <command>  # Revoke trust for a hook command
```
