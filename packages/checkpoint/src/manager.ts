import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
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

function isInsideRoot(root: string, target: string, allowEqual = false): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  if (rel === "") return allowEqual;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Resolves a path by calling realpathSync on its deepest existing ancestor and
 * appending any remaining non-existent path segments.
 */
function resolveThroughExistingAncestors(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = abs;

  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return missingSegments.length > 0
        ? path.join(real, ...missingSegments.reverse())
        : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw err;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function checkWorkspaceContainment(workspaceRoot: string, resolvedTarget: string): string | null {
  if (!isInsideRoot(workspaceRoot, resolvedTarget, false)) {
    return `Refused to restore outside workspaceRoot (${workspaceRoot})`;
  }

  let realRoot: string;
  let realParent: string;
  try {
    realRoot = resolveThroughExistingAncestors(workspaceRoot);
    realParent = resolveThroughExistingAncestors(path.dirname(resolvedTarget));
  } catch (err) {
    return `Unable to verify path containment: ${err instanceof Error ? err.message : String(err)}`;
  }

  if (!isInsideRoot(realRoot, realParent, true)) {
    return `Refused to restore through symlink outside workspaceRoot (${workspaceRoot})`;
  }

  // If the target itself already exists as a symlink, ensure its target stays within realRoot
  try {
    const stat = fs.lstatSync(resolvedTarget);
    if (stat.isSymbolicLink()) {
      const linkDest = fs.readlinkSync(resolvedTarget);
      const absLinkTarget = path.resolve(realParent, linkDest);
      const realLinkTarget = resolveThroughExistingAncestors(absLinkTarget);
      if (!isInsideRoot(realRoot, realLinkTarget, false)) {
        return `Refused to restore over symlink pointing outside workspaceRoot (${workspaceRoot})`;
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return `Unable to inspect restore target: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  return null;
}

function formatExecError(err: unknown): string {
  if (err && typeof err === "object") {
    const stderr = (err as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim().length > 0) {
      return stderr.trim();
    }
    const stdout = (err as { stdout?: unknown }).stdout;
    if (typeof stdout === "string" && stdout.trim().length > 0) {
      return stdout.trim();
    }
  }
  return err instanceof Error ? err.message : String(err);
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

  private resolveTargetPath(filePath: string): string {
    return this.workspaceRoot
      ? path.resolve(this.workspaceRoot, filePath)
      : path.resolve(filePath);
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
      const seen = new Set<string>();
      for (const fp of filePaths) {
        const resolved = this.resolveTargetPath(fp);
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        if (this.workspaceRoot && checkWorkspaceContainment(this.workspaceRoot, resolved)) {
          continue;
        }
        const snapshot = this.store.snapshotFile(resolved, this.maxFileSize, true);
        if (snapshot) {
          snapshot.path = fp;
          files.push(snapshot);
        }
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
    const resolved = this.resolveTargetPath(filePath);
    if (this.workspaceRoot && checkWorkspaceContainment(this.workspaceRoot, resolved)) {
      return null;
    }
    const snap = this.store.snapshotFile(resolved, this.maxFileSize, true);
    if (snap) snap.path = filePath;
    return snap;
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
          if (entry.type === "file_edit" || entry.fileCount > 0) {
            const loaded = this.store.load(this.sessionId, entry.id);
            if (loaded) chain.push(loaded);
          }
        }
      } else {
        chain.push(checkpoint);
      }

      const toRestore = new Map<string, FileSnapshot>();
      for (const cp of chain) {
        // Iterate in reverse within a checkpoint so the first snapshot for a path wins
        for (let j = cp.files.length - 1; j >= 0; j--) {
          const snap = cp.files[j]!;
          toRestore.set(this.resolveTargetPath(snap.path), snap);
        }
      }

      for (const [resolvedPath, snapshot] of toRestore) {
        if (this.workspaceRoot) {
          const containmentError = checkWorkspaceContainment(this.workspaceRoot, resolvedPath);
          if (containmentError) {
            errors.push({ path: snapshot.path, error: containmentError });
            continue;
          }
        }

        try {
          if (snapshot.existed === false) {
            let existingStat: fs.Stats | null = null;
            try {
              existingStat = fs.lstatSync(resolvedPath);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                throw err;
              }
            }
            if (existingStat) {
              if (existingStat.isDirectory()) {
                errors.push({
                  path: snapshot.path,
                  error: "Refused to remove directory during file restore",
                });
                continue;
              }
              fs.unlinkSync(resolvedPath);
              filesRemoved.push(snapshot.path);
            }
            continue;
          }

          // Determine target permission mode: prefer snapshot.mode, else preserve existing regular file's mode
          let targetMode = snapshot.mode !== undefined ? snapshot.mode & 0o777 : undefined;
          if (targetMode === undefined) {
            try {
              const existingStat = fs.lstatSync(resolvedPath);
              if (existingStat.isFile()) {
                targetMode = existingStat.mode & 0o777;
              }
            } catch {
              // File does not exist yet; use default mode
            }
          }

          const dir = path.dirname(resolvedPath);
          fs.mkdirSync(dir, { recursive: true });
          const data =
            snapshot.encoding === "base64"
              ? Buffer.from(snapshot.content, "base64")
              : Buffer.from(snapshot.content, "utf-8");
          const tmpPath = `${resolvedPath}.helm-restore.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
          try {
            fs.writeFileSync(tmpPath, data);
            if (targetMode !== undefined) {
              try {
                fs.chmodSync(tmpPath, targetMode);
              } catch {
                // Ignore chmod failures on restricted filesystems
              }
            }
            fs.renameSync(tmpPath, resolvedPath);
          } catch (writeErr) {
            try {
              fs.unlinkSync(tmpPath);
            } catch {
              // ignore cleanup error
            }
            throw writeErr;
          }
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
    const cwd = this.workspaceRoot ?? process.cwd();
    if (!fs.existsSync(cwd)) {
      return { success: false, output: `Working directory does not exist: ${cwd}` };
    }

    const opts = {
      cwd,
      timeout: 10_000,
    };

    try {
      const { stdout: inside } = await execFileAsync(
        "git",
        ["rev-parse", "--is-inside-work-tree"],
        opts,
      );
      if (inside.trim() !== "true") {
        return { success: false, output: "Not a git repository" };
      }
    } catch {
      return { success: false, output: "Not a git repository" };
    }

    if (action === "stash") {
      try {
        await execFileAsync("git", ["rev-parse", "--verify", "HEAD"], opts);
      } catch {
        return {
          success: false,
          output: "Cannot stash checkpoint: repository has no commits yet",
        };
      }
    }

    const label = `helm-checkpoint: ${message ?? this.nextId()}`;

    try {
      if (action === "stash") {
        const { stdout } = await execFileAsync(
          "git",
          ["stash", "push", "-u", "-m", label],
          opts,
        );
        return { success: true, output: stdout.trim() };
      } else {
        await execFileAsync("git", ["add", "-A"], opts);
        const { stdout } = await execFileAsync(
          "git",
          ["commit", "-m", label, "--allow-empty"],
          opts,
        );
        return { success: true, output: stdout.trim() };
      }
    } catch (err) {
      return {
        success: false,
        output: formatExecError(err),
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
