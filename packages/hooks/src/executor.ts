// packages/hooks/src/executor.ts

import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { HookDecision, HookHandlerDef, HookInput, HookOutput, HookResult } from "./types.js";

const DEFAULT_TIMEOUT = 5000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const SIGKILL_GRACE_MS = 500;
const FORCE_SETTLE_AFTER_KILL_MS = 200;
const MAX_HOOK_OUTPUT_BYTES = 128 * 1024;
const VALID_DECISIONS = new Set<HookDecision>(["allow", "deny", "modify"]);

const SECRET_ENV_KEY_RE =
  /(?:^|_)(API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY|CREDENTIALS?)(?:$|_)/i;

function sanitizeEnvValue(value: string): string {
  return value.replaceAll("\0", "");
}

/**
 * Build a sanitized environment for hook subprocesses:
 * - Strips secret env vars (API keys, tokens, passwords, private keys, credentials)
 * - Does not mutate process.env
 * - Exposes stringified, NUL-free Helm hook context variables
 */
export function buildHookEnv(input: HookInput, cwd: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !SECRET_ENV_KEY_RE.test(key)) {
      env[key] = sanitizeEnvValue(value);
    }
  }
  env.HELM_HOOK_EVENT = sanitizeEnvValue(String(input.event));
  env.HELM_SESSION_ID = sanitizeEnvValue(String(input.session_id));
  env.HELM_CWD = sanitizeEnvValue(String(cwd));
  if (input.tool_name !== undefined) {
    env.HELM_TOOL_NAME = sanitizeEnvValue(String(input.tool_name));
  } else {
    delete env.HELM_TOOL_NAME;
  }
  return env;
}

function safeJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, val: unknown) => {
    if (typeof val === "bigint") return val.toString();
    if (val !== null && typeof val === "object") {
      if (seen.has(val)) return "[Circular]";
      seen.add(val);
    }
    return val;
  });
}

function formatExitError(exitCode: number, stderr: string): string {
  return stderr
    ? `Hook exited with code ${exitCode}: ${stderr}`
    : `Hook exited with code ${exitCode}`;
}

/**
 * Execute a single hook handler (command type).
 *
 * - Sends HookInput as JSON to stdin
 * - Reads HookOutput as JSON from stdout (including structured JSON decisions on non-zero exit)
 * - Passes a secret-filtered environment with HELM_* context vars
 * - Respects timeout and abort signal (with detached process-group SIGTERM -> SIGKILL cleanup)
 * - Never throws — errors are captured in HookResult
 */
export async function executeHandler(
  handler: HookHandlerDef,
  input: HookInput,
  signal?: AbortSignal,
): Promise<HookResult> {
  const startTime = Date.now();
  const command = typeof handler.command === "string" ? handler.command.trim() : "";
  if (!command) {
    return {
      decision: "allow",
      error: "Hook command is empty",
      durationMs: 0,
    };
  }

  const timeout =
    typeof handler.timeout === "number" && Number.isFinite(handler.timeout) && handler.timeout > 0
      ? Math.min(handler.timeout, MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT;

  if (signal?.aborted) {
    return {
      decision: "allow",
      error: "Hook aborted before execution",
      durationMs: 0,
    };
  }

  try {
    const result = await spawnCommand(command, input, timeout, signal);
    const durationMs = Date.now() - startTime;

    if (result.timedOut) {
      return {
        decision: "allow",
        timedOut: true,
        error: `Hook timed out after ${timeout}ms`,
        durationMs,
      };
    }

    if (result.aborted) {
      return {
        decision: "allow",
        error: "Hook aborted",
        durationMs,
      };
    }

    if (result.signal !== null) {
      return {
        decision: "allow",
        error: result.stderr
          ? `Hook terminated by signal ${result.signal}: ${result.stderr}`
          : `Hook terminated by signal ${result.signal}`,
        durationMs,
      };
    }

    if (result.exitCode !== 0) {
      const exitError = formatExitError(result.exitCode, result.stderr);
      // Still honor explicit structured JSON HookOutput on non-zero exit (e.g. exit 2 + JSON deny)
      const structured = parseStructuredHookJson(result.stdout);
      if (structured && hasRecognizedHookField(structured)) {
        const decision = structured.decision ?? "allow";
        const reason =
          structured.reason ?? (decision === "deny" && result.stderr ? result.stderr : undefined);
        return {
          decision,
          reason,
          modifiedInput: structured.modified_input,
          systemMessage: structured.system_message,
          error: exitError,
          durationMs,
        };
      }
      return {
        decision: "allow",
        error: exitError,
        durationMs,
      };
    }

    if (result.stdoutTruncated) {
      const structured = parseStructuredHookJson(result.stdout);
      if (structured) {
        return {
          decision: structured.decision ?? "allow",
          reason: structured.reason,
          modifiedInput: structured.modified_input,
          systemMessage: structured.system_message,
          durationMs,
        };
      }
      if (result.stdout.startsWith("{")) {
        return {
          decision: "allow",
          error: `Hook stdout exceeded ${MAX_HOOK_OUTPUT_BYTES} byte limit and could not be parsed as JSON`,
          durationMs,
        };
      }
    }

    // Parse JSON output (tolerant on exit code 0: falls back to plain-text system_message)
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
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  timedOut: boolean;
  aborted: boolean;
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
      resolve({
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "Aborted",
        stdoutTruncated: false,
        timedOut: false,
        aborted: true,
      });
      return;
    }

    let timedOut = false;
    let aborted = false;
    let settled = false;
    let terminated = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let forceSettleTimer: ReturnType<typeof setTimeout> | undefined;

    const cwd = input.cwd || process.cwd();
    const env = buildHookEnv(input, cwd);

    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn("sh", ["-c", command], {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
    } catch (err) {
      resolve({
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        stdoutTruncated: false,
        timedOut: false,
        aborted: false,
      });
      return;
    }

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (res: SpawnResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };

    const terminate = () => {
      if (settled || terminated) return;
      terminated = true;
      killProcessGroup(proc.pid, "SIGTERM");
      killTimer = setTimeout(() => {
        if (settled) return;
        killProcessGroup(proc.pid, "SIGKILL");
        // Guard against grandchildren in a new session keeping stdio pipes open after SIGKILL
        forceSettleTimer = setTimeout(() => {
          if (settled) return;
          try { proc.stdin?.destroy(); } catch { /* ignore */ }
          try { proc.stdout?.destroy(); } catch { /* ignore */ }
          try { proc.stderr?.destroy(); } catch { /* ignore */ }
          finish({
            exitCode: 1,
            signal: "SIGKILL",
            stdout: stripBomAndTrim(stdout + stdoutDecoder.end()),
            stderr: stripBomAndTrim(stderr + stderrDecoder.end()),
            stdoutTruncated,
            timedOut,
            aborted,
          });
        }, FORCE_SETTLE_AFTER_KILL_MS);
        forceSettleTimer.unref?.();
      }, SIGKILL_GRACE_MS);
      killTimer.unref?.();
    };

    const timer = setTimeout(() => {
      if (settled || aborted) return;
      timedOut = true;
      terminate();
    }, timeout);

    const onAbort = () => {
      if (settled || timedOut) return;
      aborted = true;
      terminate();
    };
    if (externalSignal) {
      externalSignal.addEventListener("abort", onAbort, { once: true });
    }

    proc.stdout?.on("error", () => {
      // Ignore stream errors on forced shutdown
    });
    proc.stderr?.on("error", () => {
      // Ignore stream errors on forced shutdown
    });

    proc.stdout?.on("data", (data: Buffer) => {
      if (stdoutBytes >= MAX_HOOK_OUTPUT_BYTES) {
        stdoutTruncated = true;
        return;
      }
      const remaining = MAX_HOOK_OUTPUT_BYTES - stdoutBytes;
      if (data.length > remaining) {
        stdoutTruncated = true;
      }
      const slice = data.length > remaining ? data.subarray(0, remaining) : data;
      stdoutBytes += slice.length;
      stdout += stdoutDecoder.write(slice);
    });

    proc.stderr?.on("data", (data: Buffer) => {
      if (stderrBytes >= MAX_HOOK_OUTPUT_BYTES) return;
      const remaining = MAX_HOOK_OUTPUT_BYTES - stderrBytes;
      const slice = data.length > remaining ? data.subarray(0, remaining) : data;
      stderrBytes += slice.length;
      stderr += stderrDecoder.write(slice);
    });

    // Write input JSON to stdin (handle EPIPE if process exits early)
    proc.stdin?.on("error", () => {
      // Ignore stdin errors (EPIPE when process exits before we write)
    });
    try {
      const inputJson = safeJsonStringify(input);
      proc.stdin?.write(inputJson);
    } catch {
      // Serialization or write error — still close stdin below to avoid deadlock
    } finally {
      try {
        proc.stdin?.end();
      } catch {
        // Ignore
      }
    }

    proc.on("close", (code, sig) => {
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      finish({
        exitCode: code ?? 1,
        signal: sig,
        stdout: stripBomAndTrim(stdout),
        stderr: stripBomAndTrim(stderr),
        stdoutTruncated,
        timedOut,
        aborted,
      });
    });

    proc.on("error", (err) => {
      finish({
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: err.message,
        stdoutTruncated: false,
        timedOut,
        aborted,
      });
    });
  });
}

function stripBomAndTrim(text: string): string {
  return text.replace(/^\uFEFF/, "").trim();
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

function hasRecognizedHookField(output: HookOutput): boolean {
  return (
    output.decision !== undefined ||
    output.reason !== undefined ||
    output.modified_input !== undefined ||
    output.system_message !== undefined
  );
}

/**
 * Extract a structured HookOutput JSON object from stdout without falling back to plain text.
 * Checks full stdout, last non-empty JSON line, and trailing multi-line JSON object.
 */
function parseStructuredHookJson(stdout: string): HookOutput | null {
  if (!stdout) return null;

  try {
    const parsed = parseJsonHookObject(JSON.parse(stdout) as unknown);
    if (parsed) return parsed;
  } catch {
    // Fall through to trailing-JSON checks
  }

  // Check last non-empty line (e.g. hook printed diagnostic logs before final JSON line)
  const rawLines = stdout.split(/\r?\n/);
  for (let i = rawLines.length - 1; i >= 0; i--) {
    const line = rawLines[i]!.trim();
    if (!line) continue;
    if (line.startsWith("{") && line.endsWith("}")) {
      try {
        const parsed = parseJsonHookObject(JSON.parse(line) as unknown);
        if (parsed) return parsed;
      } catch {
        // Continue to multi-line check below
      }
    }
    break;
  }

  // Check trailing pretty-printed multi-line JSON object ending with "}"
  if (stdout.endsWith("}")) {
    for (let i = rawLines.length - 1; i >= 0; i--) {
      if (rawLines[i]!.trimStart().startsWith("{")) {
        const candidate = rawLines.slice(i).join("\n").trim();
        try {
          const parsed = parseJsonHookObject(JSON.parse(candidate) as unknown);
          if (parsed) return parsed;
        } catch {
          // Try an earlier opening brace line
        }
      }
    }
  }

  return null;
}

/**
 * Parse hook output from stdout on exit code 0.
 * Tolerant: checks structured JSON object (full, last line, or trailing multiline),
 * else treats non-empty output as system_message.
 */
function parseHookOutput(stdout: string): HookOutput {
  if (!stdout) return {};

  const structured = parseStructuredHookJson(stdout);
  if (structured) return structured;

  return { system_message: stdout };
}
