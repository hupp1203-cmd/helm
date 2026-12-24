// packages/mcp/src/registry.ts
import type { Tool, RiskLevel } from "@helm/core";
import type { JsonlJournal } from "@helm/core";
import type { AnyMcpServerConfig } from "./types.js";
import { McpClient } from "./client.js";
import { mcpToolToHelmTool } from "./schema.js";

/**
 * Manages multiple MCP server connections and aggregates their tools.
 */
export class McpRegistry {
  private clients = new Map<string, McpClient>();
  private riskLevels = new Map<string, RiskLevel | undefined>();
  private journal?: JsonlJournal;
  private runId: string;

  constructor(journal?: JsonlJournal, runId?: string) {
    this.journal = journal;
    this.runId = runId ?? "mcp";
  }

  /**
   * Connect to all configured MCP servers in parallel.
   * A single server failure does NOT prevent other servers from connecting.
   */
  async connect(
    configs: AnyMcpServerConfig[],
  ): Promise<
    { serverName: string; status: "connected" | "failed"; error?: string }[]
  > {
    const results = await Promise.all(
      configs.map(async (cfg) => {
        try {
          // Disconnect existing client with the same name before replacing
          const existing = this.clients.get(cfg.name);
          if (existing) {
            await existing.disconnect().catch(() => {});
            this.clients.delete(cfg.name);
          }

          const client = new McpClient(cfg);
          await client.connect(cfg);
          this.clients.set(cfg.name, client);
          this.riskLevels.set(cfg.name, cfg.riskLevel as RiskLevel | undefined);

          // Best-effort journal write so journal errors never leak live clients
          if (this.journal) {
            await this.journal
              .append({
                type: "mcp:connect",
                runId: this.runId,
                serverName: cfg.name,
                toolCount: client.tools.length,
                transport: client.transportType,
                timestamp: Date.now(),
              })
              .catch(() => {});
          }

          return { serverName: cfg.name, status: "connected" as const };
        } catch (err) {
          return {
            serverName: cfg.name,
            status: "failed" as const,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );
    return results;
  }

  /**
   * Return all discovered tools across all connected MCP servers.
   * Tool names are prefixed with `${serverName}_${mcpTool.name}`.
   */
  tools(): Tool[] {
    const out: Tool[] = [];
    for (const [serverName, client] of this.clients) {
      if (!client.available) continue;
      const serverRisk = this.riskLevels.get(serverName);
      for (const mcpTool of client.tools) {
        out.push(
          mcpToolToHelmTool(mcpTool, client, serverRisk, {
            name: `${serverName}_${mcpTool.name}`,
            description: `[MCP:${serverName}] ${mcpTool.description ?? mcpTool.name}`,
          }),
        );
      }
    }
    return out;
  }

  /**
   * Combined instructions from all connected MCP servers.
   */
  instructions(): string {
    const parts: string[] = [];
    for (const [serverName, client] of this.clients) {
      if (!client.available) continue;
      if (client.instructions) {
        parts.push(`[MCP:${serverName}] ${client.instructions}`);
      }
    }
    return parts.join("\n\n");
  }

  /** Disconnect all MCP servers. Safe to call multiple times. */
  async disconnect(): Promise<void> {
    const names = [...this.clients.keys()];
    await Promise.all(
      names.map(async (name) => {
        const client = this.clients.get(name);
        if (client) {
          if (this.journal) {
            await this.journal
              .append({
                type: "mcp:disconnect",
                runId: this.runId,
                serverName: name,
                timestamp: Date.now(),
              })
              .catch(() => {});
          }
          await client.disconnect();
          this.clients.delete(name);
        }
      }),
    );
    this.riskLevels.clear();
  }

  /** Number of currently connected (available) servers. */
  get connectedCount(): number {
    let count = 0;
    for (const c of this.clients.values()) {
      if (c.available) count++;
    }
    return count;
  }

  /** Total number of tools across all connected servers. */
  get totalTools(): number {
    let count = 0;
    for (const c of this.clients.values()) {
      if (c.available) count += c.tools.length;
    }
    return count;
  }
}
