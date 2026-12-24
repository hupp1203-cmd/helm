import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import type {
  Checkpoint,
  CheckpointIndexEntry,
  CheckpointStoreOptions,
  FileSnapshot,
} from "./types.js";

// ── Checkpoint Store ─────────────────────────────────────────────────────
// Persists checkpoints to ~/.helm/checkpoints/<session-id>/*.json
// Maintains an index.json for fast listing.

function assertSafeSegment(value: string, label: string): string {
  if (!value || value.includes("/") || value.includes("\\") || value.includes("..") || value.includes("\0")) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
  return value;
}

function atomicWriteFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, "utf-8");
  fs.renameSync(tmpPath, filePath);
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export class CheckpointStore {
  private baseDir: string;
  private retentionDays: number;

  constructor(opts: CheckpointStoreOptions = {}) {
    this.baseDir =
      opts.checkpointDir ??
      path.join(os.homedir(), ".helm", "checkpoints");
    this.retentionDays = opts.retentionDays ?? 30;
  }

  // ── Directory helpers ──────────────────────────────────────────────────

  private sessionDir(sessionId: string): string {
    return path.join(this.baseDir, assertSafeSegment(sessionId, "sessionId"));
  }

  private indexPath(): string {
    return path.join(this.baseDir, "index.json");
  }

  private checkpointPath(sessionId: string, checkpointId: string): string {
    return path.join(
      this.sessionDir(sessionId),
      `${assertSafeSegment(checkpointId, "checkpointId")}.json`,
    );
  }

  // ── Index management ───────────────────────────────────────────────────

  private readIndex(): CheckpointIndexEntry[] {
    try {
      const raw = fs.readFileSync(this.indexPath(), "utf-8");
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as CheckpointIndexEntry[]) : [];
    } catch {
      return [];
    }
  }

  private writeIndex(entries: CheckpointIndexEntry[]): void {
    atomicWriteFile(this.indexPath(), JSON.stringify(entries, null, 2));
  }

  private addToIndex(entry: CheckpointIndexEntry): void {
    const entries = this.readIndex().filter(
      (e) => !(e.sessionId === entry.sessionId && e.id === entry.id),
    );
    entries.push(entry);
    this.writeIndex(entries);
  }

  private removeFromIndex(sessionId: string, checkpointId: string): void {
    const entries = this.readIndex().filter(
      (e) => !(e.sessionId === sessionId && e.id === checkpointId),
    );
    this.writeIndex(entries);
  }

  // ── CRUD ───────────────────────────────────────────────────────────────

  save(checkpoint: Checkpoint): void {
    const filePath = this.checkpointPath(checkpoint.sessionId, checkpoint.id);
    atomicWriteFile(filePath, JSON.stringify(checkpoint, null, 2));
    this.addToIndex({
      id: checkpoint.id,
      sessionId: checkpoint.sessionId,
      timestamp: checkpoint.timestamp,
      type: checkpoint.type,
      fileCount: checkpoint.files.length,
      conversationIndex: checkpoint.conversationIndex,
      description: checkpoint.description,
    });
  }

  load(sessionId: string, checkpointId: string): Checkpoint | null {
    try {
      const filePath = this.checkpointPath(sessionId, checkpointId);
      const raw = fs.readFileSync(filePath, "utf-8");
      return JSON.parse(raw) as Checkpoint;
    } catch {
      return null;
    }
  }

  list(sessionId?: string): CheckpointIndexEntry[] {
    const entries = this.readIndex();
    if (sessionId) {
      return entries.filter((e) => e.sessionId === sessionId);
    }
    return entries;
  }

  delete(sessionId: string, checkpointId: string): boolean {
    let fileRemoved = false;
    try {
      const filePath = this.checkpointPath(sessionId, checkpointId);
      fs.unlinkSync(filePath);
      fileRemoved = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        return false;
      }
    }

    const before = this.readIndex();
    const after = before.filter(
      (e) => !(e.sessionId === sessionId && e.id === checkpointId),
    );
    if (after.length !== before.length) {
      this.writeIndex(after);
    }
    return fileRemoved;
  }

  // ── Cleanup ────────────────────────────────────────────────────────────

  clean(): number {
    const cutoff = Date.now() - this.retentionDays * 24 * 60 * 60 * 1000;
    const entries = this.readIndex();
    const kept: CheckpointIndexEntry[] = [];
    let removed = 0;

    for (const entry of entries) {
      if (entry.timestamp < cutoff) {
        try {
          const filePath = this.checkpointPath(entry.sessionId, entry.id);
          if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
            removed++;
          }
        } catch {
          kept.push(entry);
        }
      } else {
        kept.push(entry);
      }
    }

    if (kept.length !== entries.length) {
      this.writeIndex(kept);
    }

    // Clean empty session directories
    try {
      const sessionDirs = fs.readdirSync(this.baseDir, { withFileTypes: true });
      for (const d of sessionDirs) {
        if (d.isDirectory()) {
          const sessionPath = path.join(this.baseDir, d.name);
          const contents = fs.readdirSync(sessionPath);
          if (contents.length === 0) {
            fs.rmdirSync(sessionPath);
          }
        }
      }
    } catch {
      // non-fatal
    }

    return removed;
  }

  // ── Helpers ────────────────────────────────────────────────────────────

  static hashContent(content: string | Buffer): string {
    return crypto.createHash("sha256").update(content).digest("hex").slice(0, 16);
  }

  snapshotFile(filePath: string, maxFileSize?: number, allowMissing = false): FileSnapshot | null {
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return null;
      }
      if (maxFileSize !== undefined && stat.size > maxFileSize) {
        return null;
      }
      const buf = fs.readFileSync(filePath);
      if (maxFileSize !== undefined && buf.length > maxFileSize) {
        return null;
      }
      const isBinary = isBinaryBuffer(buf);
      const content = isBinary ? buf.toString("base64") : buf.toString("utf-8");
      return {
        path: filePath,
        content,
        hash: CheckpointStore.hashContent(buf),
        existed: true,
        encoding: isBinary ? "base64" : "utf-8",
        mode: stat.mode & 0o777,
      };
    } catch (err) {
      if (allowMissing && (err as NodeJS.ErrnoException).code === "ENOENT") {
        return {
          path: filePath,
          content: "",
          hash: "",
          existed: false,
        };
      }
      return null;
    }
  }
}
