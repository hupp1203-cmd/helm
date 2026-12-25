import type {
  Tool,
  ToolExecutionContext,
  PermissionDecision,
  PermissionPolicy,
  RiskLevel,
} from "@helm/core";
import { type PermissionRuntime } from "./permission-runtime.js";

/** Callback invoked for interactive permission approval when no explicit deny applies. */
export type ApprovalHandler = (info: {
  toolName: string;
  args: Record<string, unknown>;
  riskLevel?: RiskLevel;
  reason: string;
}) => Promise<boolean>;

export interface ToolRuntimeOptions {
  /** Optional default timeout in ms applied to every tool execution (unset = no timeout). */
  defaultTimeoutMs?: number;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

function validateTimeoutMs(ms: number | undefined): number | undefined {
  if (ms === undefined) return undefined;
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error("defaultTimeoutMs must be a positive finite number");
  }
  return Math.min(ms, MAX_TIMEOUT_MS);
}

export class ToolRuntime {
  private tools: Map<string, Tool> = new Map();
  private approvalHandler?: ApprovalHandler;
  private defaultTimeoutMs?: number;

  constructor(
    private permissionRuntime?: PermissionRuntime,
    private permissionPolicy?: PermissionPolicy,
    options?: ToolRuntimeOptions,
  ) {
    this.defaultTimeoutMs = validateTimeoutMs(options?.defaultTimeoutMs);
  }

  setDefaultTimeout(ms: number | undefined): void {
    this.defaultTimeoutMs = validateTimeoutMs(ms);
  }

  getDefaultTimeout(): number | undefined {
    return this.defaultTimeoutMs;
  }

  setPermissionPolicy(policy: PermissionPolicy | undefined): void {
    this.permissionPolicy = policy;
  }

  getPermissionPolicy(): PermissionPolicy | undefined {
    return this.permissionPolicy;
  }

  setApprovalHandler(handler: ApprovalHandler | undefined): void {
    this.approvalHandler = handler;
  }

  hasApprovalHandler(): boolean {
    return this.approvalHandler !== undefined;
  }

  register(tool: Tool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool "${tool.name}" is already registered`);
    }
    this.tools.set(tool.name, tool);
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  replace(tool: Tool): void {
    this.tools.set(tool.name, tool);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  list(): Tool[] {
    return Array.from(this.tools.values());
  }

  getToolNames(): string[] {
    return Array.from(this.tools.keys());
  }

  /**
   * Run the permission check for a tool call so the caller (e.g. AgentLoop)
   * can journal the decision before execution.
   *
   * Returns null when no PermissionRuntime is configured (all tools allowed).
   */
  checkPermission(
    toolName: string,
    args: Record<string, unknown>,
  ): PermissionDecision | null {
    if (!this.permissionRuntime) return null;

    const tool = this.tools.get(toolName);
    return this.permissionRuntime.check(toolName, args, {
      toolRiskLevel: tool?.riskLevel,
      policy: this.permissionPolicy,
    });
  }

  /**
   * Request interactive approval for a denied tool call if an approval handler
   * is registered and the tool is not explicitly denied by the denylist.
   */
  async requestApproval(
    toolName: string,
    args: Record<string, unknown>,
    decision: PermissionDecision,
  ): Promise<PermissionDecision> {
    if (decision.allowed) return decision;
    if (!this.approvalHandler) return decision;
    if (this.permissionRuntime?.isExplicitlyDenied(toolName)) return decision;

    const tool = this.tools.get(toolName);
    const approved = await this.approvalHandler({
      toolName,
      args,
      riskLevel: tool?.riskLevel,
      reason: decision.reason ?? `Tool "${toolName}" requires approval`,
    });

    return approved
      ? { allowed: true }
      : { allowed: false, reason: decision.reason ?? "denied by user" };
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    opts?: {
      skipPermissionCheck?: boolean;
      timeoutMs?: number;
      onOutput?: ToolExecutionContext["onOutput"];
    },
  ): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) {
      return `Error: unknown tool "${name}"`;
    }

    // Permission check (if PermissionRuntime is configured and not already checked)
    if (this.permissionRuntime && !opts?.skipPermissionCheck) {
      let decision = this.checkPermission(name, args)!;
      if (!decision.allowed && this.approvalHandler) {
        decision = await this.requestApproval(name, args, decision);
      }
      if (!decision.allowed) {
        return `Error: permission denied — ${decision.reason}`;
      }
    }

    const rawOnOutput = opts?.onOutput;
    const execContext: ToolExecutionContext | undefined = rawOnOutput
      ? {
          onOutput: (chunk) => {
            try {
              rawOnOutput(chunk);
            } catch {
              // Isolate output-observer errors so tool execution is never disrupted
            }
          },
        }
      : undefined;

    const effectiveTimeoutMs =
      opts?.timeoutMs !== undefined
        ? validateTimeoutMs(opts.timeoutMs)
        : this.defaultTimeoutMs;

    if (effectiveTimeoutMs === undefined) {
      try {
        return await tool.execute(args, signal, execContext);
      } catch (err) {
        // Re-throw abort/cancellation errors so AgentLoop routes them to cancellation
        if (
          signal?.aborted ||
          (err instanceof Error &&
            (err.name === "AbortError" || (err as NodeJS.ErrnoException).code === "ABORT_ERR"))
        ) {
          throw err;
        }
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const linkedController = new AbortController();
    let timedOut = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    const onExternalAbort = () => {
      linkedController.abort(signal?.reason);
    };
    if (signal) {
      if (signal.aborted) {
        linkedController.abort(signal.reason);
      } else {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const timeoutSentinel = Symbol("tool-timeout");
    const execPromise = Promise.resolve().then(() =>
      tool.execute(args, linkedController.signal, execContext),
    );
    // Avoid unhandled rejection if tool rejects after timeout already resolved the race
    execPromise.catch(() => {});

    const timeoutPromise = new Promise<typeof timeoutSentinel>((resolve) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        resolve(timeoutSentinel);
        linkedController.abort(
          new Error(`tool "${name}" timed out after ${effectiveTimeoutMs}ms`),
        );
      }, effectiveTimeoutMs);
      timeoutHandle.unref?.();
    });

    try {
      const result = await Promise.race([execPromise, timeoutPromise]);
      if (result === timeoutSentinel) {
        return `Error: tool "${name}" timed out after ${effectiveTimeoutMs}ms`;
      }
      return result;
    } catch (err) {
      if (timedOut && !signal?.aborted) {
        return `Error: tool "${name}" timed out after ${effectiveTimeoutMs}ms`;
      }
      // Re-throw external abort/cancellation errors so AgentLoop routes them to cancellation
      if (
        signal?.aborted ||
        (err instanceof Error &&
          (err.name === "AbortError" || (err as NodeJS.ErrnoException).code === "ABORT_ERR"))
      ) {
        throw err;
      }
      return `Error: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      if (signal) {
        signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }
}
