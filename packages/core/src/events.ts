export type RunEvent =
  | { type: "run:start"; runId: string; timestamp: number; parentRunId?: string | null }
  | { type: "run:end"; runId: string; timestamp: number; exitCode: number; truncated?: boolean }
  | { type: "turn:start"; runId: string; turnIndex: number; timestamp: number }
  | {
      type: "turn:end";
      runId: string;
      turnIndex: number;
      finishReason?: string;
      truncated?: boolean;
      timestamp: number;
    }
  | {
      type: "assistant:text";
      runId: string;
      turnIndex: number;
      /** Intermediate text the model produced before issuing tool calls. */
      content: string;
      timestamp: number;
    }
  | {
      type: "tool:call";
      runId: string;
      turnIndex: number;
      toolName: string;
      toolCallId?: string;
      args: Record<string, unknown>;
      timestamp: number;
    }
  | {
      type: "tool:result";
      runId: string;
      turnIndex: number;
      toolName: string;
      toolCallId?: string;
      output: string;
      timestamp: number;
    }
  | {
      type: "error";
      runId: string;
      message: string;
      stack?: string;
      /** Error classification — omitted for legacy unclassified errors. */
      errorType?: "provider" | "tool" | "harness";
      errorCategory?: string;
      timestamp: number;
    }
  | {
      type: "run:cancelled";
      runId: string;
      reason: "external" | "timeout";
      timestamp: number;
    }
  | {
      type: "retry";
      runId: string;
      turnIndex: number;
      phase: "attempt" | "exhausted";
      attemptNumber: number;
      maxAttempts: number;
      errorMessage: string;
      delayMs: number;
      timestamp: number;
    }
  | {
      type: "permission:allowed";
      runId: string;
      turnIndex: number;
      toolName: string;
      timestamp: number;
    }
  | {
      type: "permission:denied";
      runId: string;
      turnIndex: number;
      toolName: string;
      reason: string;
      timestamp: number;
    }
  | {
      type: "compaction";
      runId: string;
      turnIndex: number;
      /** The strategy used to compact. */
      strategy: "summarize" | "truncate";
      /** Why compaction was triggered (optional for backward compatibility). */
      reason?: "budget_warning" | "context_overflow" | "manual";
      /** Number of messages before compaction. */
      messageCountBefore: number;
      /** Number of messages after compaction. */
      messageCountAfter: number;
      /** Estimated tokens before compaction. */
      tokensEstimatedBefore: number;
      /** Estimated tokens after compaction. */
      tokensEstimatedAfter: number;
      /** Human-readable summary (optional, only for summarize strategy). */
      summaryText?: string;
      timestamp: number;
    }
  | {
      type: "subagent:spawn";
      /** The parent agent's runId. */
      runId: string;
      /** The child subagent's runId. */
      childRunId: string;
      /** Task description passed to the subagent. */
      task: string;
      timestamp: number;
    }
  | {
      type: "subagent:complete";
      /** The child subagent's runId. */
      runId: string;
      parentRunId: string;
      /** Exit code from the child AgentLoop. */
      exitCode: number;
      /** Summary of what the subagent did (tool calls, results, final answer). */
      summary: string;
      /** Number of turns executed by this subagent (direct child runId only). */
      turns?: number;
      /** Wall-clock duration of the subagent run in ms. */
      durationMs?: number;
      /** Input tokens consumed by this subagent (direct child runId only). */
      inputTokens?: number;
      /** Output tokens consumed by this subagent (direct child runId only). */
      outputTokens?: number;
      /** Total cost in USD consumed by this subagent (direct child runId only). */
      costUsd?: number;
      /** True if the subagent was terminated due to its timeoutMs cap. */
      timedOut?: boolean;
      /** True if the subagent was terminated due to its maxCostUsd budget cap. */
      budgetExceeded?: boolean;
      timestamp: number;
    }
  | {
      type: "mcp:connect";
      runId: string;
      serverName: string;
      toolCount: number;
      transport: "stdio" | "sse" | "streamableHttp";
      timestamp: number;
    }
  | {
      type: "mcp:disconnect";
      runId: string;
      serverName: string;
      timestamp: number;
    }
  | {
      type: "plugin:load";
      runId: string;
      pluginName: string;
      pluginVersion: string;
      toolCount: number;
      timestamp: number;
    }
  | {
      type: "plugin:error";
      runId: string;
      pluginName: string;
      message: string;
      timestamp: number;
    }
  | {
      type: "skill:call";
      runId: string;
      skillName: string;
      input: string;
      timestamp: number;
    }
  | {
      type: "skill:error";
      runId: string;
      skillName: string;
      message: string;
      timestamp: number;
    }
  | {
      type: "hook:execute";
      runId: string;
      turnIndex: number;
      hookEvent: string;
      toolName?: string;
      status: "success" | "error" | "timeout";
      durationMs: number;
      timestamp: number;
    }
  | {
      type: "hook:deny";
      runId: string;
      turnIndex: number;
      hookEvent: string;
      toolName?: string;
      reason: string;
      timestamp: number;
    }
  | {
      type: "hook:error";
      runId: string;
      turnIndex: number;
      hookEvent: string;
      toolName?: string;
      error: string;
      durationMs: number;
      timestamp: number;
    }
  | {
      type: "memory:load";
      runId: string;
      source: string;
      scope: "user" | "project";
      lines: number;
      timestamp: number;
    }
  | {
      type: "memory:write";
      runId: string;
      memoryType: "auto" | "instruction";
      trigger?: string;
      timestamp: number;
    }
  | {
      type: "memory:clear";
      runId: string;
      scope: "session" | "project" | "all";
      timestamp: number;
    }
  | {
      type: "checkpoint:create";
      runId: string;
      checkpointId: string;
      checkpointType: "file_edit" | "prompt" | "session_start";
      files: string[];
      conversationIndex: number;
      timestamp: number;
    }
  | {
      type: "checkpoint:restore";
      runId: string;
      checkpointId: string;
      action: "code+conversation" | "conversation" | "code" | "summarize_from" | "summarize_up_to";
      filesRestored: string[];
      timestamp: number;
    }
  | {
      type: "checkpoint:summarize";
      runId: string;
      checkpointId: string;
      direction: "from_here" | "up_to_here";
      messageCountBefore: number;
      messageCountAfter: number;
      timestamp: number;
    }
  | {
      type: "checkpoint:clean";
      runId: string;
      removed: number;
      timestamp: number;
    }
  | {
      type: "usage:record";
      runId: string;
      turnIndex: number;
      provider?: string;
      model?: string;
      inputTokens: number;
      outputTokens: number;
      cachedTokens?: number;
      reasoningTokens?: number;
      costUsd?: number;
      timestamp: number;
    };

export function eventToString(event: RunEvent): string {
  return JSON.stringify(event);
}
