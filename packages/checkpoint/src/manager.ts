import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { CheckpointStore } from "./store.js";
import type {
  Checkpoint,
  CheckpointListEntry,
  CheckpointManagerOptions,
  FileSnapshot,
  RestoreAction,
  RestoreResult,
} from "./types.js";

const execFileAsync = promisify(execFile);

function isInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

// ── Checkpoint Manager ───────────────────────────────────────────────────
// High-level API for checkpoint lifecycle: create, restore, summarize.

export class CheckpointManager {
  private store: CheckpointStore;
  private sessionId: string;
  private counter = 0;
  private enabled: boolean;
  private maxFileSize: number;
  private workspaceRoot?: string;

  constructor(opts: CheckpointManagerOptions) {
    this.store = new CheckpointStore({
      checkpointDir: opts.checkpointDir,
      retentionDays: opts.retentionDays,
    });
    this.sessionId = opts.sessionId;
    this.enabled = opts.enabled !== false;
    this.maxFileSize = opts.maxFileSize ?? 1024 * 1024; // 1MB default
    this.workspaceRoot = opts.workspaceRoot ? path.resolve(opts.workspaceRoot) : undefined;
    this.counter = this.detectMaxCounter();
  }

  private detectMaxCounter(): number {
    let max = 0;
    for (const entry of this.store.list(this.sessionId)) {
      const m = /^cp-(\d+)$/.exec(entry.id);
      if (m) {
        const n = Number.parseInt(m[1]!, 10);
        if (n > max) max = n;
      }
    }
    return max;
  }

  // ── Checkpoint creation ────────────────────────────────────────────────

  createFromFileEdit(
    filePaths: string[],
    conversationIndex: number,
    description?: string,
    preSnapshots?: FileSnapshot[],
  ): Checkpoint | null {
    if (!this.enabled) return null;

    const files: FileSnapshot[] = [];
    if (preSnapshots && preSnapshots.length > 0) {
      files.push(...preSnapshots);
    } else {
      for (const fp of filePaths) {
        const snapshot = this.store.snapshotFile(fp, this.maxFileSize, true);
        if (snapshot) files.push(snapshot);
      }
    }

    if (files.length === 0) return null;

    const checkpoint: Checkpoint = {
      id: this.nextId(),
      sessionId: this.sessionId,
      timestamp: Date.now(),
      type: "file_edit",
      files,
      conversationIndex,
      description,
    };

    this.store.save(checkpoint);
    return checkpoint;
  }

  /** Capture a pre-edit snapshot of a file (records existed: false if it does not yet exist). */
  snapshotFile(filePath: string): FileSnapshot | null {
    if (!this.enabled) return null;
    return this.store.snapshotFile(filePath, this.maxFileSize, true);
  }

  createFromPrompt(
    promptText: string,
    conversationIndex: number,
  ): Checkpoint | null {
    if (!this.enabled) return null;

    const checkpoint: Checkpoint = {
      id: this.nextId(),
      sessionId: this.sessionId,
      timestamp: Date.now(),
      type: "prompt",
      files: [],
      conversationIndex,
      promptText,
    };

    this.store.save(checkpoint);
    return checkpoint;
  }

  createSessionStart(conversationIndex: number): Checkpoint | null {
    if (!this.enabled) return null;

    const checkpoint: Checkpoint = {
      id: this.nextId(),
      sessionId: this.sessionId,
      timestamp: Date.now(),
      type: "session_start",
      files: [],
      conversationIndex,
      description: "Session start",
    };

    this.store.save(checkpoint);
    return checkpoint;
  }

  // ── Checkpoint listing ─────────────────────────────────────────────────

  list(): CheckpointListEntry[] {
    return this.store.list(this.sessionId).map((e) => ({
      id: e.id,
      sessionId: e.sessionId,
      type: e.type,
      timestamp: e.timestamp,
      description: e.description ?? this.defaultDescription(e.type),
      fileCount: e.fileCount,
      conversationIndex: e.conversationIndex,
    }));
  }

  listAll(): CheckpointListEntry[] {
    return this.store.list().map((e) => ({
      id: e.id,
      sessionId: e.sessionId,
      type: e.type,
      timestamp: e.timestamp,
      description: e.description ?? this.defaultDescription(e.type),
      fileCount: e.fileCount,
      conversationIndex: e.conversationIndex,
    }));
  }

  // ── Restore ────────────────────────────────────────────────────────────

  restore(
    checkpointId: string,
    action: RestoreAction,
  ): RestoreResult | null {
    const checkpoint = this.store.load(this.sessionId, checkpointId);
    if (!checkpoint) return null;

    if (action === "summarize_from" || action === "summarize_up_to") {
      return {
        action,
        checkpointId,
        filesRestored: [],
        conversationIndex: checkpoint.conversationIndex,
        summarizeRange: {
          mode: action === "summarize_from" ? "from" : "up_to",
          boundaryIndex: checkpoint.conversationIndex,
        },
      };
    }

    const filesRestored: string[] = [];
    const filesRemoved: string[] = [];
    const errors: Array<{ path: string; error: string }> = [];

    if (action === "code+conversation" || action === "code") {
      // Collect snapshots from the target checkpoint and all subsequent file_edit checkpoints
      // in reverse chronological order so the earliest snapshot per file wins (full rewind).
      const sessionEntries = this.store.list(this.sessionId);
      const targetIdx = sessionEntries.findIndex((e) => e.id === checkpointId);
      const chain: Checkpoint[] = [];

      if (targetIdx !== -1) {
        for (let i = sessionEntries.length - 1; i >= targetIdx; i--) {
          const entry = sessionEntries[i]!;
          if (entry.type === "file_edit") {
            const loaded = this.store.load(this.sessionId, entry.id);
            if (loaded) chain.push(loaded);
          }
        }
      } else {
        chain.push(checkpoint);
      }

      const toRestore = new Map<string, FileSnapshot>();
      for (const cp of chain) {
        for (const snap of cp.files) {
          toRestore.set(path.resolve(snap.path), snap);
        }
      }

      for (const [resolvedPath, snapshot] of toRestore) {
        if (this.workspaceRoot && !isInsideRoot(this.workspaceRoot, resolvedPath)) {
          errors.push({
            path: snapshot.path,
            error: `Refused to restore outside workspaceRoot (${this.workspaceRoot})`,
          });
          continue;
        }

        try {
          if (snapshot.existed === false) {
            if (fs.existsSync(resolvedPath)) {
              fs.unlinkSync(resolvedPath);
              filesRemoved.push(snapshot.path);
            }
            continue;
          }

          const dir = path.dirname(resolvedPath);
          fs.mkdirSync(dir, { recursive: true });
          const data =
            snapshot.encoding === "base64"
              ? Buffer.from(snapshot.content, "base64")
              : Buffer.from(snapshot.content, "utf-8");
          const tmpPath = `${resolvedPath}.helm-restore.${process.pid}.${Date.now()}`;
          fs.writeFileSync(tmpPath, data);
          if (snapshot.mode !== undefined) {
            try {
              fs.chmodSync(tmpPath, snapshot.mode);
            } catch {
              // Ignore chmod failures on restricted filesystems
            }
          }
          fs.renameSync(tmpPath, resolvedPath);
          filesRestored.push(snapshot.path);
        } catch (err) {
          errors.push({
            path: snapshot.path,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return {
      action,
      checkpointId,
      filesRestored,
      ...(filesRemoved.length > 0 ? { filesRemoved } : {}),
      ...(errors.length > 0 ? { errors } : {}),
      conversationIndex: checkpoint.conversationIndex,
    };
  }

  // ── Checkpoint retrieval ───────────────────────────────────────────────

  get(checkpointId: string): Checkpoint | null {
    return this.store.load(this.sessionId, checkpointId);
  }

  // ── Cleanup ────────────────────────────────────────────────────────────

  clean(): number {
    return this.store.clean();
  }

  // ── Git checkpoint ─────────────────────────────────────────────────────

  async gitCheckpoint(
    action: "stash" | "commit",
    message?: string,
  ): Promise<{ success: boolean; output: string }> {
    const label = `helm-checkpoint: ${message ?? this.nextId()}`;
    const opts = {
      cwd: this.workspaceRoot ?? process.cwd(),
      timeout: 10_000,
    };

    try {
      if (action === "stash") {
        const { stdout } = await execFileAsync("git", ["stash", "push", "-m", label], opts);
        return { success: true, output: stdout.trim() };
      } else {
        await execFileAsync("git", ["add", "-A"], opts);
        const { stdout } = await execFileAsync("git", ["commit", "-m", label, "--allow-empty"], opts);
        return { success: true, output: stdout.trim() };
      }
    } catch (err) {
      return {
        success: false,
        output: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // ── Internal ───────────────────────────────────────────────────────────

  private nextId(): string {
    this.counter++;
    const seq = String(this.counter).padStart(3, "0");
    return `cp-${seq}`;
  }

  private defaultDescription(type: string): string {
    switch (type) {
      case "file_edit":
        return "File edit";
      case "prompt":
        return "User prompt";
      case "session_start":
        return "Session start";
      default:
        return type;
    }
  }
}
