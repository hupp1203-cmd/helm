import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { Tool, ToolExecutionContext } from "@helm/core";
import { RiskLevel } from "@helm/core";
import { WorkspaceGuard } from "./workspace-guard.js";
import { BashSafety } from "./bash-safety.js";
import type { BackgroundTaskManager } from "./background-tasks.js";

// ── Constants ───────────────────────────────────────────────────────────────

const MAX_OUTPUT_BYTES = 256 * 1024; // 256KB per stream
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const FORCE_KILL_DELAY_MS = 2_000;
const FORCE_SETTLE_DELAY_MS = 200;

const SECRET_ENV_KEY_RE =
  /(?:^|_)(API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY|CREDENTIAL)(?:$|_)/i;

const FORBIDDEN_ENV_OVERRIDES = new Set([
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "BASH_ENV",
  "ENV",
  "PATH",
  "IFS",
]);

function buildSafeBaseEnv(): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !SECRET_ENV_KEY_RE.test(key)) {
      safe[key] = value;
    }
  }
  return safe;
}

// ── Options ─────────────────────────────────────────────────────────────────

export interface BashToolOptions {
  guard: WorkspaceGuard;
  safety: BashSafety;
  workspaceRoot: string;
  /** Optional manager enabling `background: true` execution. */
  bgManager?: BackgroundTaskManager;
  /** Grace period between SIGTERM and SIGKILL in ms (default 2000). */
  forceKillDelayMs?: number;
  /** Grace period after SIGKILL + stream destroy before force-settling in ms (default 200). */
  forceSettleDelayMs?: number;
}

// ── Tool factory ────────────────────────────────────────────────────────────

export function createBashTool(opts: BashToolOptions): Tool {
  const forceKillDelayMs = opts.forceKillDelayMs ?? FORCE_KILL_DELAY_MS;
  const forceSettleDelayMs = opts.forceSettleDelayMs ?? FORCE_SETTLE_DELAY_MS;

  return {
    name: "bash",
    description:
      "Execute a bash shell command within the workspace. Safety checks block dangerous commands.",
    riskLevel: RiskLevel.CRITICAL,
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "The shell command to execute",
        },
        cwd: {
          type: "string",
          description: "Working directory relative to workspace root (defaults to workspace root)",
        },
        env: {
          type: "object",
          description: "Additional environment variables (merged with sanitized process.env)",
        },
        timeout: {
          type: "number",
          description: `Timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS})`,
        },
        background: {
          type: "boolean",
          description:
            "Run the command detached in the background and return a taskId immediately (use bash_output and bash_kill to manage it)",
        },
      },
      required: ["command"],
    },
    async execute(
      args: Record<string, unknown>,
      signal?: AbortSignal,
      context?: ToolExecutionContext,
    ): Promise<string> {
      const command = String(args.command ?? "");
      if (!command) return "Error: command is required";

      // 1. Validate timeout if supplied
      let timeoutMs = DEFAULT_TIMEOUT_MS;
      if (args.timeout !== undefined) {
        const parsed = Number(args.timeout);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          return "Error: timeout must be a positive number";
        }
        timeoutMs = Math.min(parsed, MAX_TIMEOUT_MS);
      }

      // 2. Validate env if supplied
      let extraEnv: Record<string, string> | undefined;
      if (args.env !== undefined) {
        if (typeof args.env !== "object" || args.env === null || Array.isArray(args.env)) {
          return "Error: env must be an object";
        }
        extraEnv = {};
        for (const [k, v] of Object.entries(args.env as Record<string, unknown>)) {
          if (FORBIDDEN_ENV_OVERRIDES.has(k.toUpperCase())) {
            return `Error: overriding environment variable "${k}" is not allowed`;
          }
          if (v !== undefined) {
            extraEnv[k] = String(v);
          }
        }
      }

      // 3. Validate cwd through WorkspaceGuard
      const rawCwd = args.cwd !== undefined ? String(args.cwd) : ".";
      let resolvedCwd: string;
      try {
        resolvedCwd = opts.guard.validate(rawCwd);
      } catch (err) {
        return `Error: cwd — ${err instanceof Error ? err.message : String(err)}`;
      }

      // Verify cwd exists and is a directory
      try {
        const stat = fs.statSync(resolvedCwd);
        if (!stat.isDirectory()) {
          return `Error: cwd "${rawCwd}" is not a directory`;
        }
      } catch {
        return `Error: cwd "${rawCwd}" not found`;
      }

      // 4. BashSafety check (pass resolvedCwd so relative paths resolve properly)
      const safetyResult = opts.safety.check(command, resolvedCwd);
      if (!safetyResult.safe) {
        const reason = safetyResult.reason ?? "command blocked by safety policy";
        return `Error: command blocked by safety — ${reason}`;
      }

      // 5. Check for pre-aborted signal before spawning
      if (signal?.aborted) {
        return JSON.stringify({
          exitCode: -1,
          stdout: "",
          stderr: "",
          killed: true,
          timedOut: false,
        });
      }

      const childEnv = { ...buildSafeBaseEnv(), ...extraEnv };

      // 6. Optional background execution (after full guard + safety checks)
      if (args.background === true) {
        if (!opts.bgManager) {
          return "Error: background execution is not enabled";
        }
        const info = opts.bgManager.start(command, {
          cwd: resolvedCwd,
          env: childEnv,
        });
        const payload: Record<string, unknown> = {
          background: true,
          taskId: info.id,
          pid: info.pid,
          status: info.status,
          command: info.command,
          cwd: rawCwd,
        };
        if (safetyResult.warnings && safetyResult.warnings.length > 0) {
          payload.warnings = safetyResult.warnings;
        }
        return JSON.stringify(payload);
      }

      // 7. Foreground execution
      return new Promise<string>((resolve) => {
        const child = spawn("/bin/sh", ["-c", command], {
          cwd: resolvedCwd,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
          detached: true, // own process group so we can kill the entire tree
        });

        const stdoutDecoder = new StringDecoder("utf8");
        const stderrDecoder = new StringDecoder("utf8");
        let stdout = "";
        let stderr = "";
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let stdoutTruncated = false;
        let stderrTruncated = false;
        let killed = false;
        let forceKilled = false;
        let closed = false;
        let timedOut = false;
        let settled = false;
        let exitCodeSeen: number | null = null;
        let forceHandle: ReturnType<typeof setTimeout> | undefined;
        let forceSettleHandle: ReturnType<typeof setTimeout> | undefined;

        const isProcessGroupAlive = (pgid: number): boolean => {
          if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 0) {
            return false;
          }
          try {
            process.kill(-pgid, 0);
            return true;
          } catch (err) {
            return (err as NodeJS.ErrnoException)?.code === "EPERM";
          }
        };

        const emitOutput = (stream: "stdout" | "stderr", text: string) => {
          if (text.length === 0 || !context?.onOutput) return;
          try {
            context.onOutput({ stream, text });
          } catch {
            // Isolate observer errors
          }
        };

        const destroyStreams = () => {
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
        };

        const killPg = (sig: NodeJS.Signals) => {
          try {
            if (child.pid !== undefined) {
              process.kill(-child.pid, sig);
            } else {
              child.kill(sig);
            }
          } catch {
            // Process group may already have exited
            try {
              child.kill(sig);
            } catch {
              // ignore
            }
          }
        };

        const cleanupTimersAndListeners = () => {
          clearTimeout(timeoutHandle);
          if (forceHandle) {
            clearTimeout(forceHandle);
            forceHandle = undefined;
          }
          if (forceSettleHandle) {
            clearTimeout(forceSettleHandle);
            forceSettleHandle = undefined;
          }
          if (signal) {
            signal.removeEventListener("abort", onAbort);
          }
        };

        const settlePayload = (exitCode: number | null) => {
          if (settled) return;
          settled = true;
          cleanupTimersAndListeners();
          const tailOut = stdoutDecoder.end();
          if (tailOut.length > 0) {
            stdout += tailOut;
            if (!stdoutTruncated) {
              emitOutput("stdout", tailOut);
            }
          }
          const tailErr = stderrDecoder.end();
          if (tailErr.length > 0) {
            stderr += tailErr;
            if (!stderrTruncated) {
              emitOutput("stderr", tailErr);
            }
          }

          const truncationNote = "\n[Output truncated — exceeded size limit]";
          const payload: Record<string, unknown> = {
            exitCode: exitCode ?? -1,
            stdout: stdoutTruncated ? stdout + truncationNote : stdout,
            stderr: stderrTruncated ? stderr + truncationNote : stderr,
            killed,
            timedOut,
          };
          if (safetyResult.warnings && safetyResult.warnings.length > 0) {
            payload.warnings = safetyResult.warnings;
          }
          resolve(JSON.stringify(payload));
        };

        const scheduleForceSettle = () => {
          if (forceSettleHandle || settled) return;
          forceSettleHandle = setTimeout(() => {
            if (!settled) {
              destroyStreams();
              settlePayload(exitCodeSeen);
            }
          }, forceSettleDelayMs);
          forceSettleHandle.unref?.();
        };

        const escalateKill = () => {
          if (killed || settled) return;
          killed = true;
          killPg("SIGTERM");
          forceHandle = setTimeout(() => {
            if (!settled) {
              forceKilled = true;
              killPg("SIGKILL");
              destroyStreams();
              if (closed) {
                settlePayload(exitCodeSeen);
              } else {
                scheduleForceSettle();
              }
            }
          }, forceKillDelayMs);
          forceHandle.unref?.();
        };

        const timeoutHandle = setTimeout(() => {
          if (!settled) {
            timedOut = true;
            escalateKill();
          }
        }, timeoutMs);

        const onAbort = () => {
          escalateKill();
        };
        if (signal) {
          signal.addEventListener("abort", onAbort, { once: true });
        }

        child.stdout?.on("data", (chunk: Buffer) => {
          if (stdoutTruncated) return;
          const remaining = MAX_OUTPUT_BYTES - stdoutBytes;
          if (chunk.length > remaining) {
            const decoded = stdoutDecoder.write(chunk.subarray(0, remaining));
            stdout += decoded;
            stdoutBytes = MAX_OUTPUT_BYTES;
            stdoutTruncated = true;
            emitOutput("stdout", decoded);
          } else {
            const decoded = stdoutDecoder.write(chunk);
            stdout += decoded;
            stdoutBytes += chunk.length;
            emitOutput("stdout", decoded);
          }
        });

        child.stderr?.on("data", (chunk: Buffer) => {
          if (stderrTruncated) return;
          const remaining = MAX_OUTPUT_BYTES - stderrBytes;
          if (chunk.length > remaining) {
            const decoded = stderrDecoder.write(chunk.subarray(0, remaining));
            stderr += decoded;
            stderrBytes = MAX_OUTPUT_BYTES;
            stderrTruncated = true;
            emitOutput("stderr", decoded);
          } else {
            const decoded = stderrDecoder.write(chunk);
            stderr += decoded;
            stderrBytes += chunk.length;
            emitOutput("stderr", decoded);
          }
        });

        child.on("exit", (code) => {
          exitCodeSeen = code;
          if (killed && !settled) {
            // Only fast-settle when no members of -child.pid are still alive (e.g. a detached
            // grandchild in a separate PGID holding stdio open) or after SIGKILL has been sent.
            if (forceKilled || child.pid === undefined || !isProcessGroupAlive(child.pid)) {
              scheduleForceSettle();
            }
          }
        });

        child.on("close", (exitCode) => {
          closed = true;
          if (exitCode !== null) {
            exitCodeSeen = exitCode;
          }
          if (
            killed &&
            !settled &&
            !forceKilled &&
            child.pid !== undefined &&
            isProcessGroupAlive(child.pid)
          ) {
            // Do not cancel forceHandle while SIGTERM-trapping members of -child.pid remain alive.
            return;
          }
          settlePayload(exitCode);
        });

        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          cleanupTimersAndListeners();
          destroyStreams();
          resolve(`Error: ${err.message}`);
        });
      });
    },
  };
}

// ── Background task tools ───────────────────────────────────────────────────

export function createBashOutputTool(bgManager: BackgroundTaskManager): Tool {
  return {
    name: "bash_output",
    description:
      "Retrieve stdout/stderr and status of a background bash task started with bash({ background: true }).",
    riskLevel: RiskLevel.LOW,
    parameters: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "Background task ID (e.g., bg-1)",
        },
        tailLines: {
          type: "number",
          description: "Optional number of trailing lines to return from stdout and stderr",
        },
        waitMs: {
          type: "number",
          description:
            "Optional milliseconds to wait for the task to finish before returning current output",
        },
      },
      required: ["taskId"],
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      const taskId = String(args.taskId ?? "").trim();
      if (!taskId) return "Error: taskId is required";

      let tailLines: number | undefined;
      if (args.tailLines !== undefined) {
        const parsed = Number(args.tailLines);
        if (!Number.isInteger(parsed) || parsed < 0) {
          return "Error: tailLines must be a non-negative integer";
        }
        tailLines = parsed;
      }

      let waitMs: number | undefined;
      if (args.waitMs !== undefined) {
        const parsed = Number(args.waitMs);
        if (!Number.isFinite(parsed) || parsed < 0) {
          return "Error: waitMs must be a non-negative number";
        }
        waitMs = Math.min(parsed, MAX_TIMEOUT_MS);
      }

      const output = await bgManager.getOutput(taskId, {
        tailLines,
        waitMs,
        signal,
      });
      if (!output) {
        return `Error: background task "${taskId}" not found`;
      }
      return JSON.stringify(output);
    },
  };
}

export function createBashKillTool(bgManager: BackgroundTaskManager): Tool {
  return {
    name: "bash_kill",
    description:
      "Terminate a running background bash task and its child process group.",
    riskLevel: RiskLevel.HIGH,
    parameters: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "Background task ID to terminate (e.g., bg-1)",
        },
      },
      required: ["taskId"],
    },
    async execute(args: Record<string, unknown>): Promise<string> {
      const taskId = String(args.taskId ?? "").trim();
      if (!taskId) return "Error: taskId is required";

      const info = await bgManager.kill(taskId);
      if (!info) {
        return `Error: background task "${taskId}" not found`;
      }
      return JSON.stringify({
        taskId: info.id,
        status: info.status,
        exitCode: info.exitCode,
        pid: info.pid,
        endedAt: info.endedAt,
      });
    },
  };
}

export function registerBackgroundTools(
  toolRuntime: { register(tool: Tool): void },
  bgManager: BackgroundTaskManager,
): void {
  toolRuntime.register(createBashOutputTool(bgManager));
  toolRuntime.register(createBashKillTool(bgManager));
}

// ── Registration helper ─────────────────────────────────────────────────────

export function registerBashTool(
  toolRuntime: { register(tool: Tool): void },
  workspaceRoot: string,
  bgManager?: BackgroundTaskManager,
): { guard: WorkspaceGuard; safety: BashSafety } {
  const guard = new WorkspaceGuard(workspaceRoot);
  const safety = new BashSafety(guard);
  toolRuntime.register(
    createBashTool({ guard, safety, workspaceRoot, bgManager }),
  );
  return { guard, safety };
}

// ── Risk level metadata ─────────────────────────────────────────────────────

export const BACKGROUND_TOOL_RISK_LEVELS: Record<string, RiskLevel> = {
  bash_output: RiskLevel.LOW,
  bash_kill: RiskLevel.HIGH,
};

export const BASH_TOOL_RISK_LEVEL: Record<string, RiskLevel> = {
  bash: RiskLevel.CRITICAL,
  ...BACKGROUND_TOOL_RISK_LEVELS,
};
