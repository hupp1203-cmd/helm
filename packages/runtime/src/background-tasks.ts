import { spawn, type ChildProcess } from "node:child_process";

// ── Types ───────────────────────────────────────────────────────────────────

export type BackgroundTaskStatus = "running" | "exited" | "killed";

export interface BackgroundTaskInfo {
  id: string;
  command: string;
  cwd: string;
  pid: number | null;
  status: BackgroundTaskStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
}

export interface BackgroundTaskStartOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  maxOutputBytes?: number;
}

export interface BackgroundTaskOutputOptions {
  tailLines?: number;
  waitMs?: number;
  signal?: AbortSignal;
}

export interface BackgroundTaskOutput extends BackgroundTaskInfo {
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export interface BackgroundTaskManagerOptions {
  /** Default ring-buffer cap per stream (stdout/stderr) in bytes. Default: 256 KB. */
  defaultMaxOutputBytes?: number;
  /** Grace period between SIGTERM and SIGKILL in ms. Default: 2000 ms. */
  forceKillDelayMs?: number;
  /** Grace period after SIGKILL + stream destroy before force-settling in ms. Default: 200 ms. */
  forceSettleDelayMs?: number;
}

// ── Constants ───────────────────────────────────────────────────────────────

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024; // 256 KB per stream
const DEFAULT_FORCE_KILL_DELAY_MS = 2_000;
const DEFAULT_FORCE_SETTLE_DELAY_MS = 200;
const MAX_WAIT_MS = 2_147_483_647;

// ── Byte ring buffer ────────────────────────────────────────────────────────

class ByteRingBuffer {
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private truncated = false;

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (this.maxBytes <= 0) {
      this.truncated = true;
      return;
    }

    if (chunk.length >= this.maxBytes) {
      const hadPriorBytes = this.totalBytes > 0;
      const slice = Buffer.from(chunk.subarray(chunk.length - this.maxBytes));
      this.chunks = [slice];
      this.totalBytes = slice.length;
      if (chunk.length > this.maxBytes || hadPriorBytes) {
        this.truncated = true;
      }
      return;
    }

    this.chunks.push(Buffer.from(chunk));
    this.totalBytes += chunk.length;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      this.truncated = true;
      const excess = this.totalBytes - this.maxBytes;
      const first = this.chunks[0]!;
      if (first.length <= excess) {
        this.chunks.shift();
        this.totalBytes -= first.length;
      } else {
        this.chunks[0] = first.subarray(excess);
        this.totalBytes -= excess;
      }
    }
  }

  isTruncated(): boolean {
    return this.truncated;
  }

  toString(): string {
    if (this.chunks.length === 0) return "";
    const buf =
      this.chunks.length === 1
        ? this.chunks[0]!
        : Buffer.concat(this.chunks, this.totalBytes);
    let start = 0;
    if (this.truncated) {
      // Skip any orphaned UTF-8 continuation bytes left at the front after trimming
      while (start < buf.length && start < 3 && (buf[start]! & 0xc0) === 0x80) {
        start++;
      }
    }
    return buf.subarray(start).toString("utf8");
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function tailLinesOf(text: string, count: number): string {
  if (count <= 0 || text.length === 0) return "";
  const hasTrailingNewline = text.endsWith("\n");
  const lines = hasTrailingNewline
    ? text.slice(0, -1).split("\n")
    : text.split("\n");
  if (lines.length <= count) return text;
  const sliced = lines.slice(-count).join("\n");
  return hasTrailingNewline ? sliced + "\n" : sliced;
}

function killProcessGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  try {
    if (child.pid !== undefined) {
      process.kill(-child.pid, sig);
    } else {
      child.kill(sig);
    }
  } catch {
    try {
      child.kill(sig);
    } catch {
      // Process or process group already exited
    }
  }
}

function destroyChildStreams(child: ChildProcess): void {
  try {
    child.stdout?.destroy();
  } catch {
    // ignore
  }
  try {
    child.stderr?.destroy();
  } catch {
    // ignore
  }
}

// ── Internal state ──────────────────────────────────────────────────────────

interface ManagedTask {
  info: BackgroundTaskInfo;
  child: ChildProcess;
  stdoutBuf: ByteRingBuffer;
  stderrBuf: ByteRingBuffer;
  waiters: Set<() => void>;
  settled: boolean;
  killRequested: boolean;
  exitCodeSeen: number | null;
  killPromise?: Promise<BackgroundTaskInfo>;
  settle: (status: "exited" | "killed", exitCode: number | null) => void;
}

// ── BackgroundTaskManager ───────────────────────────────────────────────────

export class BackgroundTaskManager {
  private tasks = new Map<string, ManagedTask>();
  private nextId = 1;
  private readonly defaultMaxOutputBytes: number;
  private readonly forceKillDelayMs: number;
  private readonly forceSettleDelayMs: number;

  constructor(options?: BackgroundTaskManagerOptions) {
    this.defaultMaxOutputBytes =
      options?.defaultMaxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.forceKillDelayMs =
      options?.forceKillDelayMs ?? DEFAULT_FORCE_KILL_DELAY_MS;
    this.forceSettleDelayMs =
      options?.forceSettleDelayMs ?? DEFAULT_FORCE_SETTLE_DELAY_MS;
  }

  start(command: string, opts: BackgroundTaskStartOptions): BackgroundTaskInfo {
    const id = `bg-${this.nextId++}`;
    const maxOutputBytes = opts.maxOutputBytes ?? this.defaultMaxOutputBytes;
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });

    const info: BackgroundTaskInfo = {
      id,
      command,
      cwd: opts.cwd,
      pid: child.pid ?? null,
      status: "running",
      exitCode: null,
      startedAt: Date.now(),
      endedAt: null,
    };

    const stdoutBuf = new ByteRingBuffer(maxOutputBytes);
    const stderrBuf = new ByteRingBuffer(maxOutputBytes);
    const waiters = new Set<() => void>();

    const task: ManagedTask = {
      info,
      child,
      stdoutBuf,
      stderrBuf,
      waiters,
      settled: false,
      killRequested: false,
      exitCodeSeen: null,
      settle: (status, exitCode) => {
        if (task.settled) return;
        task.settled = true;
        task.info.status = task.killRequested ? "killed" : status;
        task.info.exitCode = exitCode;
        task.info.endedAt = Date.now();
        const callbacks = [...task.waiters];
        task.waiters.clear();
        for (const cb of callbacks) {
          cb();
        }
      },
    };

    this.tasks.set(id, task);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf.push(chunk);
    });

    child.on("exit", (code) => {
      task.exitCodeSeen = code;
    });

    child.on("close", (code, sig) => {
      const status: "exited" | "killed" =
        task.killRequested || sig !== null ? "killed" : "exited";
      task.settle(status, code);
    });

    child.on("error", (err) => {
      stderrBuf.push(Buffer.from(`${err.message}\n`, "utf8"));
      destroyChildStreams(child);
      task.settle(task.killRequested ? "killed" : "exited", -1);
    });

    return { ...info };
  }

  get(id: string): BackgroundTaskInfo | undefined {
    const task = this.tasks.get(id);
    return task ? { ...task.info } : undefined;
  }

  list(): BackgroundTaskInfo[] {
    return Array.from(this.tasks.values(), (t) => ({ ...t.info }));
  }

  runningCount(): number {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.info.status === "running") {
        count++;
      }
    }
    return count;
  }

  async getOutput(
    id: string,
    opts?: BackgroundTaskOutputOptions,
  ): Promise<BackgroundTaskOutput | undefined> {
    const task = this.tasks.get(id);
    if (!task) return undefined;

    const waitMs = opts?.waitMs;
    const signal = opts?.signal;
    if (
      waitMs !== undefined &&
      Number.isFinite(waitMs) &&
      waitMs > 0 &&
      !task.settled &&
      !signal?.aborted
    ) {
      const cappedWaitMs = Math.min(waitMs, MAX_WAIT_MS);
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          task.waiters.delete(finish);
          signal?.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, cappedWaitMs);
        timer.unref?.();
        task.waiters.add(finish);
        signal?.addEventListener("abort", finish, { once: true });
      });
    }

    let stdout = task.stdoutBuf.toString();
    let stderr = task.stderrBuf.toString();
    if (opts?.tailLines !== undefined) {
      stdout = tailLinesOf(stdout, opts.tailLines);
      stderr = tailLinesOf(stderr, opts.tailLines);
    }

    return {
      ...task.info,
      stdout,
      stderr,
      stdoutTruncated: task.stdoutBuf.isTruncated(),
      stderrTruncated: task.stderrBuf.isTruncated(),
    };
  }

  async kill(id: string): Promise<BackgroundTaskInfo | undefined> {
    const task = this.tasks.get(id);
    if (!task) return undefined;
    if (task.settled) return { ...task.info };
    if (task.killPromise) return task.killPromise;

    task.killRequested = true;

    task.killPromise = new Promise<BackgroundTaskInfo>((resolve) => {
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
      let forceSettleTimer: ReturnType<typeof setTimeout> | undefined;

      const onExitDuringKill = () => {
        if (!task.settled) {
          scheduleForceSettle();
        }
      };

      const finish = () => {
        if (forceKillTimer !== undefined) {
          clearTimeout(forceKillTimer);
          forceKillTimer = undefined;
        }
        if (forceSettleTimer !== undefined) {
          clearTimeout(forceSettleTimer);
          forceSettleTimer = undefined;
        }
        task.child.off("exit", onExitDuringKill);
        task.waiters.delete(finish);
        resolve({ ...task.info });
      };

      const scheduleForceSettle = () => {
        if (forceSettleTimer !== undefined || task.settled) return;
        forceSettleTimer = setTimeout(() => {
          if (!task.settled) {
            destroyChildStreams(task.child);
            task.settle("killed", task.exitCodeSeen);
          }
        }, this.forceSettleDelayMs);
        forceSettleTimer.unref?.();
      };

      task.waiters.add(finish);
      task.child.once("exit", onExitDuringKill);

      // If main process already exited (e.g., grandchild holding stdio open),
      // don't wait the full SIGTERM grace before destroying streams and settling.
      if (task.exitCodeSeen !== null) {
        killProcessGroup(task.child, "SIGKILL");
        destroyChildStreams(task.child);
        scheduleForceSettle();
        return;
      }

      killProcessGroup(task.child, "SIGTERM");

      forceKillTimer = setTimeout(() => {
        if (!task.settled) {
          killProcessGroup(task.child, "SIGKILL");
          destroyChildStreams(task.child);
          scheduleForceSettle();
        }
      }, this.forceKillDelayMs);
      forceKillTimer.unref?.();
    });

    return task.killPromise;
  }

  async killAll(): Promise<void> {
    const runningIds: string[] = [];
    for (const task of this.tasks.values()) {
      if (!task.settled) {
        runningIds.push(task.info.id);
      }
    }
    if (runningIds.length === 0) return;
    await Promise.all(runningIds.map((id) => this.kill(id)));
  }
}
