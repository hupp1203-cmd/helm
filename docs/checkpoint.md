# Checkpoint

Auto-tracking file edits with workspace-safe rewind, git checkpoints, and range summarization.

## How It Works

1. **Pre-edit snapshot** — before each `write`/`edit`/`multi_edit`/`apply_patch`/`delete_file` tool call (`onToolStart`, after `WorkspaceGuard` validation), `checkpointMgr.snapshotFile()` captures every targeted file (including all files referenced in a multi-file `apply_patch` unified diff via `parseUnifiedDiff`, `existed: false` for newly created files, full-buffer null/UTF-8 detection with `base64` encoding for binary files, and POSIX `mode`).
2. **Checkpoint creation** — after successful edit (`onToolComplete`), a `file_edit` checkpoint stores all pre-edit snapshots (`FileSnapshot[]`) atomically, safely handling deleted files in diff previews.
3. **Rewind** — restore files and/or conversation history to any checkpoint; restores enforce `realpathSync` `workspaceRoot` containment (blocking symlink escapes), preserve POSIX `mode` (e.g. executable `0o755` scripts), restore deleted files, and remove newly created files that did not exist before the edit (without removing directories).
4. **Summarize** — compress conversation history from or up to a checkpoint using `Compaction`.

## Checkpoint Types

| Type | Trigger | Content |
|------|---------|---------|
| `session_start` | REPL starts | Session marker at index 0 |
| `prompt` | User sends message | Conversation index and prompt text |
| `file_edit` | `write`/`edit`/`multi_edit`/`apply_patch`/`delete_file` | Pre-edit file snapshots (`FileSnapshot[]`, atomic JSON) |

## `CheckpointManager`

```typescript
import { CheckpointManager } from '@helm/checkpoint';

const mgr = new CheckpointManager({
  sessionId: 'my-session',
  checkpointDir: '~/.helm/checkpoints',
  retentionDays: 30,
  workspaceRoot: process.cwd(),
  enabled: true,
});

const preSnap = mgr.snapshotFile('/path/to/file.ts');
const cp = mgr.createFromFileEdit(
  ['/path/to/file.ts'],
  5,
  'edit file.ts',
  preSnap ? [preSnap] : undefined,
);

const sessionCps = mgr.list();
const allCps = mgr.listAll();
const result = mgr.restore(cp!.id, 'code+conversation');
const gitRes = await mgr.gitCheckpoint('stash', 'before-refactor');
const removed = mgr.clean();
```

`CheckpointStore.snapshotFile(filePath, maxFileSize?, allowMissing = false)` returns `null` on `ENOENT` by default; `CheckpointManager.snapshotFile()` passes `allowMissing = true` and enforces workspace containment. `gitCheckpoint('stash' | 'commit', message?)` includes untracked files (`-u`) and handles non-git directories and unborn-HEAD repositories cleanly.

## Restore Actions

| Action | Number | Behavior |
|--------|--------|----------|
| `code+conversation` | `1` | Restore files and slice conversation history |
| `conversation` | `2` | Slice conversation history only |
| `code` | `3` | Restore files only |
| `summarize_from` | `4` | Compact messages from checkpoint onward |
| `summarize_up_to` | `5` | Compact messages up to checkpoint |
| `cancel` | `6` | Cancel rewind |

## CLI Commands

```
/rewind                                      # Show checkpoint table and actions
/rewind <checkpoint-id> <1-6|action>         # Execute rewind or summarization
/checkpoint list                             # List checkpoints for current session
/checkpoint restore <id> [action]            # Restore a checkpoint
/checkpoint git [stash|commit] [message]     # Run safe execFile git checkpoint
/checkpoint clean                            # Remove expired checkpoints
```

## CLI Flags

```bash
pnpm repl --no-checkpoint
pnpm repl --checkpoint-retention=7
pnpm repl --checkpoint-dir=~/.helm/checkpoints
pnpm repl --git-checkpoint
```
