// packages/mcp/src/client.ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpServerConfig, McpHttpServerConfig, McpToolDef, McpToolContent, McpToolResult } from "./types.js";
import { McpError } from "./types.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TOOL_PAGES = 50;

/** Expand `${VAR_NAME}` placeholders from `process.env`. */
export function expandEnvVars(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    return process.env[name] ?? "";
  });
}

function expandRecord(rec?: Record<string, string>): Record<string, string> | undefined {
  if (!rec) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = expandEnvVars(v);
  }
  return out;
}

/**
 * Manages a single MCP server connection over stdio or HTTP.
 *
 * Lifecycle: connect → listTools → callTool (× N) → disconnect
 *
 * Error handling follows graceful degradation: if the server crashes or
 * times out, the client transitions to an unavailable state and all
 * subsequent tool calls return error results instead of throwing.
 */
export class McpClient {
  private client: Client;
  private transport: Transport | null = null;
  private _available = false;
  private _tools: McpToolDef[] = [];
  private _instructions: string | undefined;
  private _transportType: "stdio" | "sse" | "streamableHttp" = "stdio";
  readonly serverName: string;
  readonly timeoutMs: number;
  private connectPromise: Promise<void> | null = null;
  private disconnected = false;

  constructor(config: McpServerConfig | McpHttpServerConfig) {
    this.serverName = config.name;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this._transportType = config.transport ?? "stdio";

    this.client = new Client(
      { name: "helm", version: "0.0.0" },
      { capabilities: {} },
    );
    this.attachClientHandlers();
  }

  private attachClientHandlers(): void {
    this.client.onclose = () => {
      this._available = false;
    };
    this.client.onerror = () => {
      // Keep graceful degradation — errors surface via callTool results
    };
  }

  /** True if the server is connected and responsive. */
  get available(): boolean {
    return this._available && this.transport !== null;
  }

  /** The tools discovered during the last successful listTools call. */
  get tools(): McpToolDef[] {
    return this._tools;
  }

  /** Server instructions from the MCP initialize handshake. */
  get instructions(): string | undefined {
    return this._instructions;
  }

  /** The transport type used for this connection. */
  get transportType(): "stdio" | "sse" | "streamableHttp" {
    return this._transportType;
  }

  /**
   * Connect using config. Dispatches on `transport` field:
   * - `undefined` | `"stdio"` → spawns a subprocess via stdio
   * - `"sse"` → connects via SSE (deprecated, prefer streamableHttp)
   * - `"streamableHttp"` → connects via Streamable HTTP (recommended)
   */
  async connect(config: McpServerConfig | McpHttpServerConfig): Promise<void> {
    if (config.transport === "sse" || config.transport === "streamableHttp") {
      return this.connectHttp(config);
    }
    if (config.transport !== undefined && config.transport !== "stdio") {
      throw new McpError(
        `unsupported MCP transport: "${String(config.transport)}"`,
        this.serverName,
      );
    }
    if (this.connectPromise) return this.connectPromise;
    if (this.transport) {
      await this.disconnect();
    }

    const stdioConfig = config as McpServerConfig;
    const transport = new StdioClientTransport({
      command: stdioConfig.command,
      args: stdioConfig.args ?? [],
      env: expandRecord(stdioConfig.env as Record<string, string> | undefined),
      stderr: "pipe",
    });

    this.connectPromise = this._connect(transport);
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  /**
   * Connect to an MCP server over HTTP (SSE or Streamable HTTP).
   */
  async connectHttp(config: McpHttpServerConfig): Promise<void> {
    if (this.connectPromise) return this.connectPromise;
    if (this.transport) {
      await this.disconnect();
    }

    let url: URL;
    try {
      url = new URL(config.url);
    } catch (err) {
      throw new McpError(
        `invalid MCP server URL "${config.url}"`,
        this.serverName,
        err,
      );
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new McpError(
        `unsupported URL protocol "${url.protocol}" (only http: and https: are allowed)`,
        this.serverName,
      );
    }

    const expandedHeaders = expandRecord(config.headers as Record<string, string> | undefined);
    const requestInit: RequestInit | undefined = expandedHeaders
      ? { headers: expandedHeaders }
      : undefined;

    const transport =
      config.transport === "sse"
        ? new SSEClientTransport(url, { requestInit })
        : new StreamableHTTPClientTransport(url, { requestInit });

    this.connectPromise = this._connect(transport);
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  /**
   * Connect using a pre-built transport. Used in tests with
   * InMemoryTransport; production code should use connect().
   */
  async connectTransport(transport: Transport): Promise<void> {
    if (this.connectPromise) return this.connectPromise;
    if (this.transport) {
      await this.disconnect();
    }
    this.connectPromise = this._connect(transport);
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private async _connect(transport: Transport): Promise<void> {
    this.disconnected = false;
    this.transport = transport;

    const timeout = this.timeoutMs;
    const timeoutErr = new McpError(
      `connection timed out after ${timeout}ms`,
      this.serverName,
    );

    try {
      await withTimeout(
        this.client.connect(transport),
        timeout,
        timeoutErr,
      );

      if (this.disconnected) {
        try { await this.client.close(); } catch { /* best-effort */ }
        this.transport = null;
        this._available = false;
        return;
      }

      const caps = this.client.getServerCapabilities();
      const discovered: McpToolDef[] = [];
      if (!caps || caps.tools) {
        let cursor: string | undefined;
        for (let page = 0; page < MAX_TOOL_PAGES; page++) {
          const resp = await withTimeout(
            this.client.listTools(cursor ? { cursor } : undefined),
            timeout,
            new McpError("tools/list timed out", this.serverName),
          );
          for (const t of resp.tools ?? []) {
            discovered.push({
              name: t.name,
              description: t.description,
              inputSchema: (t.inputSchema ?? { type: "object", properties: {} }) as McpToolDef["inputSchema"],
            });
          }
          if (!resp.nextCursor) break;
          cursor = resp.nextCursor;
        }
      }

      if (this.disconnected) {
        try { await this.client.close(); } catch { /* best-effort */ }
        this.transport = null;
        this._available = false;
        return;
      }

      this._tools = discovered;
      this._instructions = this.client.getInstructions() ?? undefined;
      this._available = true;
    } catch (err) {
      try { await this.client.close(); } catch { /* best-effort */ }
      try { await transport.close(); } catch { /* best-effort */ }
      this.transport = null;
      this._available = false;
      if (err instanceof McpError) throw err;
      throw new McpError(
        err instanceof Error ? err.message : String(err),
        this.serverName,
        err,
      );
    }
  }

  /**
   * Call a tool on the MCP server. Returns structured content blocks.
   * If the server is unavailable, returns an error result instead of
   * throwing — this is graceful degradation.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpToolResult> {
    if (!this.available) {
      return {
        content: [
          {
            type: "text",
            text: `Error: MCP server "${this.serverName}" is unavailable`,
          },
        ],
        isError: true,
      };
    }

    if (signal?.aborted) {
      return {
        content: [{ type: "text", text: "Error: aborted" }],
        isError: true,
      };
    }

    try {
      const result = await withTimeoutAndAbort(
        this.client.callTool({ name, arguments: args }),
        this.timeoutMs,
        new McpError(
          `tools/call "${name}" timed out after ${this.timeoutMs}ms`,
          this.serverName,
        ),
        signal,
      );

      return {
        content: (result.content as McpToolContent[]) ?? [],
        isError: (result.isError as boolean | undefined) ?? false,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        err instanceof Error &&
        /(transport|closed|not connected|epipe|econnrefused|fetch failed)/i.test(msg)
      ) {
        this._available = false;
      }
      const text = msg.startsWith("Error:") ? msg : `Error: ${msg}`;
      return {
        content: [{ type: "text", text }],
        isError: true,
      };
    }
  }

  /** Close the connection. Safe to call multiple times. */
  async disconnect(): Promise<void> {
    this.disconnected = true;
    this._available = false;
    this._tools = [];
    this._instructions = undefined;
    try {
      if (this.transport) {
        await this.client.close();
      }
    } catch {
      // Best-effort cleanup.
    } finally {
      this.transport = null;
    }
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  error: Error,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(error), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function withTimeoutAndAbort<T>(
  promise: Promise<T>,
  ms: number,
  timeoutError: Error,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) {
    return withTimeout(promise, ms, timeoutError);
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return withTimeout(
    Promise.race([promise, abortPromise]),
    ms,
    timeoutError,
  ).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}
