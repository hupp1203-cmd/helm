// packages/hooks/src/executor.ts

import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { HookDecision, HookHandlerDef, HookInput, HookOutput, HookResult } from "./types.js";

const DEFAULT_TIMEOUT = 5000;
const MAX_HOOK_OUTPUT_BYTES = 128 * 1024;
const VALID_DECISIONS = new Set<HookDecision>(["allow", "deny", "modify"]);

/**
 * Execute a single hook handler (command type).
 *
 * - Sends HookInput as JSON to stdin
 * - Reads HookOutput as JSON from stdout
 * - Respects timeout and abort signal (with process-group kill)
 * - Never throws — errors are captured in HookResult
 */
export async function executeHandler(
  handler: HookHandlerDef,
  input: HookInput,
  signal?: AbortSignal,
): Promise<HookResult> {
  const startTime = Date.now();
  const timeout =
    typeof handler.timeout === "number" && Number.isFinite(handler.timeout) && handler.timeout > 0
      ? handler.timeout
      : DEFAULT_TIMEOUT;

  if (signal?.aborted) {
    return {
      decision: "allow",
      error: "Hook aborted before execution",
      durationMs: 0,
    };
  }

  try {
    const result = await spawnCommand(handler.command, input, timeout, signal);
    const durationMs = Date.now() - startTime;

    if (result.timedOut) {
      return {
        decision: "allow",
        timedOut: true,
        error: `Hook timed out after ${timeout}ms`,
        durationMs,
      };
    }

    if (result.exitCode !== 0) {
      return {
        decision: "allow",
        error: `Hook exited with code ${result.exitCode}: ${result.stderr}`,
        durationMs,
      };
    }

    // Parse JSON output
    const output = parseHookOutput(result.stdout);
    return {
      decision: output.decision ?? "allow",
      reason: output.reason,
      modifiedInput: output.modified_input,
      systemMessage: output.system_message,
      durationMs,
    };
  } catch (err) {
    return {
      decision: "allow",
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - startTime,
    };
  }
}

interface SpawnResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function killProcessGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // Already exited
    }
  }
}

function spawnCommand(
  command: string,
  input: HookInput,
  timeout: number,
  externalSignal?: AbortSignal,
): Promise<SpawnResult> {
  return new Promise((resolve) => {
    if (externalSignal?.aborted) {
      resolve({ exitCode: 1, stdout: "", stderr: "Aborted", timedOut: false });
      return;
    }

    let timedOut = false;
    let settled = false;
    let exited = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const proc = spawn("sh", ["-c", command], {
      cwd: input.cwd || process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });

    const terminate = () => {
      if (exited) return;
      killProcessGroup(proc.pid, "SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (!exited) killProcessGroup(proc.pid, "SIGKILL");
        }, 1500);
        killTimer.unref?.();
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeout);

    const onAbort = () => {
      terminate();
    };
    if (externalSignal) {
      externalSignal.addEventListener("abort", onAbort, { once: true });
    }

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (res: SpawnResult) => {
      if (settled) return;
      settled = true;
      exited = true;
      cleanup();
      resolve(res);
    };

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;

    proc.stdout.on("data", (data: Buffer) => {
      if (stdoutBytes >= MAX_HOOK_OUTPUT_BYTES) return;
      const remaining = MAX_HOOK_OUTPUT_BYTES - stdoutBytes;
      const slice = data.length > remaining ? data.subarray(0, remaining) : data;
      stdoutBytes += slice.length;
      stdout += stdoutDecoder.write(slice);
    });

    proc.stderr.on("data", (data: Buffer) => {
      if (stderrBytes >= MAX_HOOK_OUTPUT_BYTES) return;
      const remaining = MAX_HOOK_OUTPUT_BYTES - stderrBytes;
      const slice = data.length > remaining ? data.subarray(0, remaining) : data;
      stderrBytes += slice.length;
      stderr += stderrDecoder.write(slice);
    });

    // Write input JSON to stdin (handle EPIPE if process exits early)
    proc.stdin.on("error", () => {
      // Ignore stdin errors (EPIPE when process exits before we write)
    });
    try {
      const inputJson = JSON.stringify(input);
      proc.stdin.write(inputJson);
    } catch {
      // Serialization or write error — still close stdin below to avoid deadlock
    } finally {
      try {
        proc.stdin.end();
      } catch {
        // Ignore
      }
    }

    proc.on("close", (code) => {
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      finish({
        exitCode: code ?? 1,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        timedOut,
      });
    });

    proc.on("error", (err) => {
      finish({
        exitCode: 1,
        stdout: "",
        stderr: err.message,
        timedOut,
      });
    });
  });
}

function parseJsonHookObject(parsed: unknown): HookOutput | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const decision =
    typeof obj.decision === "string" && VALID_DECISIONS.has(obj.decision as HookDecision)
      ? (obj.decision as HookDecision)
      : undefined;
  const modified_input =
    obj.modified_input && typeof obj.modified_input === "object" && !Array.isArray(obj.modified_input)
      ? (obj.modified_input as Record<string, unknown>)
      : undefined;
  return {
    decision,
    reason: typeof obj.reason === "string" ? obj.reason : undefined,
    modified_input,
    system_message: typeof obj.system_message === "string" ? obj.system_message : undefined,
  };
}

/**
 * Parse hook output from stdout.
 * Tolerant: checks full stdout JSON first, then last non-empty line, else treats as system_message.
 */
function parseHookOutput(stdout: string): HookOutput {
  if (!stdout) return {};

  try {
    const parsed = parseJsonHookObject(JSON.parse(stdout) as unknown);
    return parsed ?? {};
  } catch {
    // Check last non-empty line for JSON payload (in case hook printed logs before JSON)
    const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const lastLine = lines[lines.length - 1];
    if (lastLine && lastLine.startsWith("{") && lastLine.endsWith("}")) {
      try {
        const parsed = parseJsonHookObject(JSON.parse(lastLine) as unknown);
        if (parsed) return parsed;
      } catch {
        // Fall through to plain-text system_message
      }
    }
    return { system_message: stdout };
  }
}
