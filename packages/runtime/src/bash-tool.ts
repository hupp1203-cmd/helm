import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { Tool } from "@helm/core";
import { RiskLevel } from "@helm/core";
import { WorkspaceGuard } from "./workspace-guard.js";
import { BashSafety } from "./bash-safety.js";

// ── Constants ───────────────────────────────────────────────────────────────

const MAX_OUTPUT_BYTES = 256 * 1024; // 256KB per stream
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const FORCE_KILL_DELAY_MS = 2_000;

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
}

// ── Tool factory ────────────────────────────────────────────────────────────

export function createBashTool(opts: BashToolOptions): Tool {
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
      },
      required: ["command"],
    },
    async execute(
      args: Record<string, unknown>,
      signal?: AbortSignal,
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
        return JSON.stringify({ exitCode: -1, stdout: "", stderr: "", killed: true });
      }

      // 6. Execute
      const childEnv = { ...buildSafeBaseEnv(), ...extraEnv };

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
        let exited = false;
        let forceHandle: ReturnType<typeof setTimeout> | undefined;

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

        const escalateKill = () => {
          if (killed || exited) return;
          killed = true;
          killPg("SIGTERM");
          forceHandle = setTimeout(() => {
            if (!exited) killPg("SIGKILL");
          }, FORCE_KILL_DELAY_MS);
          forceHandle.unref?.();
        };

        const cleanupTimersAndListeners = () => {
          exited = true;
          clearTimeout(timeoutHandle);
          if (forceHandle) {
            clearTimeout(forceHandle);
            forceHandle = undefined;
          }
          if (signal) {
            signal.removeEventListener("abort", onAbort);
          }
        };

        const timeoutHandle = setTimeout(() => {
          escalateKill();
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
            stdout += stdoutDecoder.write(chunk.subarray(0, remaining));
            stdoutBytes = MAX_OUTPUT_BYTES;
            stdoutTruncated = true;
          } else {
            stdout += stdoutDecoder.write(chunk);
            stdoutBytes += chunk.length;
          }
        });

        child.stderr?.on("data", (chunk: Buffer) => {
          if (stderrTruncated) return;
          const remaining = MAX_OUTPUT_BYTES - stderrBytes;
          if (chunk.length > remaining) {
            stderr += stderrDecoder.write(chunk.subarray(0, remaining));
            stderrBytes = MAX_OUTPUT_BYTES;
            stderrTruncated = true;
          } else {
            stderr += stderrDecoder.write(chunk);
            stderrBytes += chunk.length;
          }
        });

        child.on("close", (exitCode) => {
          cleanupTimersAndListeners();
          stdout += stdoutDecoder.end();
          stderr += stderrDecoder.end();

          const truncationNote = "\n[Output truncated — exceeded size limit]";
          const payload: Record<string, unknown> = {
            exitCode: exitCode ?? -1,
            stdout: stdoutTruncated ? stdout + truncationNote : stdout,
            stderr: stderrTruncated ? stderr + truncationNote : stderr,
            killed,
          };
          if (safetyResult.warnings && safetyResult.warnings.length > 0) {
            payload.warnings = safetyResult.warnings;
          }
          resolve(JSON.stringify(payload));
        });

        child.on("error", (err) => {
          cleanupTimersAndListeners();
          resolve(`Error: ${err.message}`);
        });
      });
    },
  };
}

// ── Registration helper ─────────────────────────────────────────────────────

export function registerBashTool(
  toolRuntime: { register(tool: Tool): void },
  workspaceRoot: string,
): { guard: WorkspaceGuard; safety: BashSafety } {
  const guard = new WorkspaceGuard(workspaceRoot);
  const safety = new BashSafety(guard);
  toolRuntime.register(
    createBashTool({ guard, safety, workspaceRoot }),
  );
  return { guard, safety };
}

// ── Risk level metadata ─────────────────────────────────────────────────────

export const BASH_TOOL_RISK_LEVEL: Record<string, RiskLevel> = {
  bash: RiskLevel.CRITICAL,
};
