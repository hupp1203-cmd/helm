import type { Tool, PermissionDecision, PermissionPolicy, RiskLevel } from "@helm/core";
import { type PermissionRuntime } from "./permission-runtime.js";

/** Callback invoked for interactive permission approval when no explicit deny applies. */
export type ApprovalHandler = (info: {
  toolName: string;
  args: Record<string, unknown>;
  riskLevel?: RiskLevel;
  reason: string;
}) => Promise<boolean>;

export class ToolRuntime {
  private tools: Map<string, Tool> = new Map();
  private approvalHandler?: ApprovalHandler;

  constructor(
    private permissionRuntime?: PermissionRuntime,
    private permissionPolicy?: PermissionPolicy,
  ) {}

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
    opts?: { skipPermissionCheck?: boolean },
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

    try {
      return await tool.execute(args, signal);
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
}
