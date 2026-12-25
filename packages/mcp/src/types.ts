// packages/mcp/src/types.ts
/** Configuration for a single MCP server connection over stdio. */
export interface McpServerConfig {
  /** Transport discriminator. Defaults to "stdio" when omitted. */
  transport?: "stdio";
  /** Human-readable name for this server (must be unique). */
  name: string;
  /** Executable to spawn (e.g. "node", "python", "npx"). */
  command: string;
  /** Arguments passed to the executable. */
  args?: string[];
  /** Environment variables merged into the child process. */
  env?: Record<string, string>;
  /** Connection timeout in ms (default 10_000). */
  timeoutMs?: number;
  /** Risk level for all tools from this server (default MEDIUM). */
  riskLevel?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
}

/**
 * Configuration for an MCP server connection over HTTP (SSE or Streamable HTTP).
 *
 * SSE transport (spec 2024-11-05):
 *   Client opens GET /sse → server sends SSE event stream.
 *   Client → Server messages go via HTTP POST to the endpoint URL.
 *   Server → Client messages flow through the SSE stream.
 *   NOTE: SSEClientTransport is deprecated in the MCP SDK in favor of
 *   StreamableHTTPClientTransport, but many servers still use SSE.
 *
 * Streamable HTTP transport (spec 2025-03-26+):
 *   Both directions flow through a single HTTP endpoint.
 *   Supports JSON-RPC batching, session management, and resumability.
 *   This is the recommended transport for new deployments.
 */
export interface McpHttpServerConfig {
  transport: "sse" | "streamableHttp";
  /** Human-readable name for this server (must be unique). */
  name: string;
  /** URL of the MCP server endpoint (e.g. "https://example.com/mcp" or "https://example.com/sse"). */
  url: string;
  /** Optional HTTP headers (e.g. Authorization). */
  headers?: Record<string, string>;
  /** Connection timeout in ms (default 10_000). */
  timeoutMs?: number;
  /** Risk level for all tools from this server (default MEDIUM). */
  riskLevel?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
}

/** Union of all MCP server config variants. */
export type AnyMcpServerConfig = McpServerConfig | McpHttpServerConfig;

/** The subset of an MCP Tool definition that Helm cares about. */
export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema: {
    type: "object";
    properties?: Record<string, unknown>;
    required?: string[];
  };
}

/**
 * Structured content returned by an MCP tool call.
 * Covers the MCP content block spec (text, image, audio, resource, resource_link).
 */
export type McpToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; text?: string; blob?: string; mimeType?: string } }
  | { type: "resource_link"; uri: string; name: string; description?: string; mimeType?: string };

/** Structured JSON-RPC / transport error details preserved on tool failures. */
export interface McpRpcError {
  /** JSON-RPC 2.0 error code when the failure originated from a JSON-RPC error response or SDK error. */
  code?: number;
  /** Human-readable error message. */
  message: string;
  /** Optional JSON-RPC `error.data` payload. */
  data?: unknown;
}

export interface McpToolResult {
  content: McpToolContent[];
  isError?: boolean;
  /** Structured output returned by MCP tools with an outputSchema (spec 2025-06-18+). */
  structuredContent?: Record<string, unknown>;
  /** Preserved JSON-RPC or transport error metadata when the call failed at the protocol level. */
  error?: McpRpcError;
}

/** Error thrown when an MCP server-level failure occurs. */
export class McpError extends Error {
  /** JSON-RPC error code if available (either explicitly provided or extracted from cause). */
  public readonly code?: number;
  /** JSON-RPC error data payload if available (either explicitly provided or extracted from cause). */
  public readonly data?: unknown;

  constructor(
    message: string,
    public readonly serverName: string,
    public readonly cause?: unknown,
    code?: number,
    data?: unknown,
  ) {
    super(`[mcp:${serverName}] ${message}`);
    this.name = "McpError";
    if (code !== undefined) {
      this.code = code;
    } else if (
      cause !== null &&
      typeof cause === "object" &&
      typeof (cause as { code?: unknown }).code === "number"
    ) {
      this.code = (cause as { code: number }).code;
    }
    if (data !== undefined) {
      this.data = data;
    } else if (
      cause !== null &&
      typeof cause === "object" &&
      "data" in cause &&
      (cause as { data?: unknown }).data !== undefined
    ) {
      this.data = (cause as { data: unknown }).data;
    }
  }
}
