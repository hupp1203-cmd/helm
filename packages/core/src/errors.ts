/**
 * Error taxonomy for the Helm harness.
 *
 * Every error that occurs during an agent run is classified into one of three
 * top-level types: provider, tool, or harness. Each variant carries a
 * `retryable` flag so the retry layer doesn't need its own classification
 * logic.
 *
 * Usage:
 *   const ae = classifyAgentError(thrownError);
 *   if (ae.retryable) { ... retry ... }
 */

export type AgentError = ProviderError | ToolError | HarnessError;

export interface ProviderError {
  type: "provider";
  category:
    | "rate_limit"
    | "server_error"
    | "auth_failure"
    | "context_overflow"
    | "network"
    | "timeout"
    | "unknown";
  message: string;
  retryable: boolean;
  statusCode?: number;
}

export interface ToolError {
  type: "tool";
  category: "tool_error" | "tool_not_found" | "tool_timeout";
  message: string;
  retryable: boolean;
  toolName?: string;
}

export interface HarnessError {
  type: "harness";
  category:
    | "invalid_state"
    | "journal_write_failure"
    | "budget_exhausted"
    | "subagent_crash"
    | "max_turns"
    | "internal";
  message: string;
  retryable: boolean;
}

const PROVIDER_RETRYABLE: Record<ProviderError["category"], boolean> = {
  rate_limit: true,
  server_error: true,
  network: true,
  timeout: true,
  auth_failure: false,
  context_overflow: false,
  unknown: false,
};

const CONTEXT_LENGTH_ERROR_RE =
  /context_length_exceeded|maximum context length|prompt is too long|input is too long|request too large|exceeds the maximum number of tokens|too many tokens|context window.*(?:exceed|limit|overflow|full)|token limit.*exceed|maximum prompt length|reduce the length of the messages/i;

const NON_OVERFLOW_STATUSES = new Set([401, 403, 429]);

/** Error subclass that carries a structured AgentError payload. */
export class HelmError extends Error {
  readonly agentError: AgentError;
  constructor(error: AgentError, cause?: unknown) {
    super(error.message, cause !== undefined ? { cause } : undefined);
    this.name = "HelmError";
    this.agentError = error;
  }
}

function isHelmError(err: unknown): err is HelmError {
  return (
    err instanceof HelmError ||
    (err instanceof Error &&
      err.name === "HelmError" &&
      "agentError" in err &&
      typeof (err as { agentError?: unknown }).agentError === "object" &&
      (err as { agentError?: unknown }).agentError !== null)
  );
}

/**
 * Classify any thrown value into the AgentError taxonomy.
 * Provider.send / Tool.execute throwers should throw HelmError so their
 * structured payload flows through directly; unknown throws are classified
 * as provider/unknown.
 */
export function classifyAgentError(err: unknown): AgentError {
  if (isHelmError(err)) {
    return err.agentError;
  }
  if (err instanceof Error && err.name === "AbortError") {
    return {
      type: "harness",
      category: "internal",
      message: err.message,
      retryable: false,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    type: "provider",
    category: "unknown",
    message,
    retryable: false,
  };
}

/**
 * Return true if an error (or raw provider error message) indicates a provider
 * context-window / prompt-length overflow. Excludes auth (401/403) and rate-limit (429) errors.
 */
export function isContextLengthError(err: unknown): boolean {
  const classified = classifyAgentError(err);
  if (classified.type !== "provider") {
    return false;
  }
  if (classified.category === "context_overflow") {
    return true;
  }
  if (
    classified.category === "auth_failure" ||
    classified.category === "rate_limit" ||
    (classified.statusCode !== undefined && NON_OVERFLOW_STATUSES.has(classified.statusCode))
  ) {
    return false;
  }
  if (err !== null && typeof err === "object") {
    const rawStatus =
      (err as { status?: unknown; statusCode?: unknown }).status ??
      (err as { statusCode?: unknown }).statusCode;
    if (typeof rawStatus === "number" && NON_OVERFLOW_STATUSES.has(rawStatus)) {
      return false;
    }
  }
  return CONTEXT_LENGTH_ERROR_RE.test(classified.message);
}

/** Create a HelmError for a provider-level failure. */
export function providerError(
  category: ProviderError["category"],
  message: string,
  statusCode?: number,
  cause?: unknown,
): HelmError {
  return new HelmError(
    {
      type: "provider",
      category,
      message,
      retryable: PROVIDER_RETRYABLE[category],
      statusCode,
    },
    cause,
  );
}

/** Create a HelmError for a tool-level failure. */
export function toolError(
  category: ToolError["category"],
  message: string,
  toolName?: string,
  retryable = false,
  cause?: unknown,
): HelmError {
  return new HelmError(
    {
      type: "tool",
      category,
      message,
      retryable,
      toolName,
    },
    cause,
  );
}

/** Create a HelmError for a harness-level failure. */
export function harnessError(
  category: HarnessError["category"],
  message: string,
  retryable = false,
  cause?: unknown,
): HelmError {
  return new HelmError(
    {
      type: "harness",
      category,
      message,
      retryable,
    },
    cause,
  );
}
