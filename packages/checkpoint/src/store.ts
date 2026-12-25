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

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function assertSafeSegment(value: string, label: string): string {
  if (
    !value ||
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("..") ||
    value.includes("\0")
  ) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
  return value;
}

function atomicWriteFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf-8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function decodeTextOrBinary(buf: Buffer): { encoding: "utf-8" | "base64"; content: string } {
  if (buf.includes(0)) {
    return { encoding: "base64", content: buf.toString("base64") };
  }
  try {
    const text = utf8FatalDecoder.decode(buf);
    return { encoding: "utf-8", content: text };
  } catch {
    return { encoding: "base64", content: buf.toString("base64") };
  }
}

function isValidIndexEntry(value: unknown): value is CheckpointIndexEntry {
  if (!value || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.id === "string" &&
    typeof e.sessionId === "string" &&
    typeof e.timestamp === "number" &&
    Number.isFinite(e.timestamp) &&
    typeof e.type === "string"
  );
}

function isValidCheckpoint(value: unknown): value is Checkpoint {
  if (!value || typeof value !== "object") return false;
  const cp = value as Record<string, unknown>;
  return (
    typeof cp.id === "string" &&
    typeof cp.sessionId === "string" &&
    typeof cp.timestamp === "number" &&
    typeof cp.type === "string" &&
    Array.isArray(cp.files) &&
    typeof cp.conversationIndex === "number"
  );
}

export class CheckpointStore {
  private baseDir: string;
  private retentionDays: number;

  constructor(opts: CheckpointStoreOptions = {}) {
    this.baseDir =
      opts.checkpointDir ??
      path.join(os.homedir(), ".helm", "checkpoints");
    const days = opts.retentionDays;
    this.retentionDays =
      typeof days === "number" && Number.isFinite(days) ? Math.max(0, days) : 30;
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
      return Array.isArray(parsed) ? parsed.filter(isValidIndexEntry) : [];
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
      const parsed: unknown = JSON.parse(raw);
      return isValidCheckpoint(parsed) ? parsed : null;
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
    const keptKeys = new Set<string>();
    let removed = 0;

    for (const entry of entries) {
      if (entry.timestamp < cutoff) {
        try {
          const filePath = this.checkpointPath(entry.sessionId, entry.id);
          try {
            fs.unlinkSync(filePath);
            removed++;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
              kept.push(entry);
              keptKeys.add(`${entry.sessionId}\0${entry.id}`);
            }
          }
        } catch {
          // Unsafe segment in index: drop from index without touching filesystem
        }
      } else {
        kept.push(entry);
        keptKeys.add(`${entry.sessionId}\0${entry.id}`);
      }
    }

    if (kept.length !== entries.length) {
      this.writeIndex(kept);
    }

    // Clean expired orphan checkpoint files and empty session directories
    try {
      const sessionDirs = fs.readdirSync(this.baseDir, { withFileTypes: true });
      for (const d of sessionDirs) {
        if (!d.isDirectory() || d.isSymbolicLink()) continue;
        const sessionPath = path.join(this.baseDir, d.name);
        try {
          const files = fs.readdirSync(sessionPath, { withFileTypes: true });
          for (const f of files) {
            if (!f.isFile() || f.isSymbolicLink() || !f.name.endsWith(".json")) continue;
            const id = f.name.slice(0, -".json".length);
            if (keptKeys.has(`${d.name}\0${id}`)) continue;
            const fullPath = path.join(sessionPath, f.name);
            try {
              let ts: number | null = null;
              try {
                const parsed: unknown = JSON.parse(fs.readFileSync(fullPath, "utf-8"));
                if (isValidCheckpoint(parsed) && Number.isFinite(parsed.timestamp)) {
                  ts = parsed.timestamp;
                }
              } catch {
                // Fall back to mtime for corrupt orphan files
              }
              if (ts === null) {
                ts = fs.lstatSync(fullPath).mtimeMs;
              }
              if (ts < cutoff) {
                fs.unlinkSync(fullPath);
                removed++;
              }
            } catch {
              // non-fatal per file
            }
          }

          const remaining = fs.readdirSync(sessionPath);
          if (remaining.length === 0) {
            fs.rmdirSync(sessionPath);
          }
        } catch {
          // non-fatal per session dir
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
      const { encoding, content } = decodeTextOrBinary(buf);
      return {
        path: filePath,
        content,
        hash: CheckpointStore.hashContent(buf),
        existed: true,
        encoding,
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
