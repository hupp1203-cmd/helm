import type { RiskLevel } from "./permission.js";

export interface ToolExecutionContext {
  /** Optional real-time output callback for streaming stdout/stderr chunks during tool execution. */
  onOutput?: (chunk: { stream: "stdout" | "stderr"; text: string }) => void;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Risk level for non-interactive policy decisions. */
  riskLevel?: RiskLevel;
  execute(
    args: Record<string, unknown>,
    signal?: AbortSignal,
    context?: ToolExecutionContext,
  ): Promise<string>;
}
