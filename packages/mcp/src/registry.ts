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
  private generation = 0;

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
    const gen = this.generation;
    const seenBatchNames = new Set<string>();

    const results = await Promise.all(
      configs.map(async (cfg) => {
        if (!cfg || typeof cfg.name !== "string" || cfg.name.trim() === "") {
          return {
            serverName: String(cfg?.name ?? ""),
            status: "failed" as const,
            error: "MCP server name must not be empty",
          };
        }

        if (seenBatchNames.has(cfg.name)) {
          return {
            serverName: cfg.name,
            status: "failed" as const,
            error: `duplicate MCP server name "${cfg.name}"`,
          };
        }
        seenBatchNames.add(cfg.name);

        let client: McpClient | null = null;
        try {
          // Disconnect existing client with the same name before replacing
          const existing = this.clients.get(cfg.name);
          if (existing) {
            this.clients.delete(cfg.name);
            this.riskLevels.delete(cfg.name);
            await existing.disconnect().catch(() => {});
          }

          if (this.generation !== gen) {
            return {
              serverName: cfg.name,
              status: "failed" as const,
              error: "registry disconnected during connect",
            };
          }

          client = new McpClient(cfg);
          await client.connect(cfg);

          // Guard against registry.disconnect() running while connect() was in flight
          if (this.generation !== gen || !client.available) {
            await client.disconnect().catch(() => {});
            return {
              serverName: cfg.name,
              status: "failed" as const,
              error:
                this.generation !== gen
                  ? "registry disconnected during connect"
                  : `MCP server "${cfg.name}" closed during connect`,
            };
          }

          // Guard against a concurrent connect() call inserting a client for the same name
          const replaced = this.clients.get(cfg.name);
          if (replaced && replaced !== client) {
            await replaced.disconnect().catch(() => {});
          }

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
          if (client) {
            await client.disconnect().catch(() => {});
          }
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
   * Tool names are prefixed with `${serverName}_${mcpTool.name}`, with
   * deterministic disambiguation if two servers' prefixed names collide.
   */
  tools(): Tool[] {
    const out: Tool[] = [];
    const usedNames = new Set<string>();

    for (const [serverName, client] of this.clients) {
      if (!client.available) continue;
      const serverRisk = this.riskLevels.get(serverName);
      for (const mcpTool of client.tools) {
        const baseName = `${serverName}_${mcpTool.name}`;
        let uniqueName = baseName;
        if (usedNames.has(uniqueName)) {
          let suffix = 2;
          while (usedNames.has(`${baseName}_${suffix}`)) {
            suffix++;
          }
          uniqueName = `${baseName}_${suffix}`;
        }
        usedNames.add(uniqueName);

        out.push(
          mcpToolToHelmTool(mcpTool, client, serverRisk, {
            name: uniqueName,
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

  /** Disconnect all MCP servers. Safe to call multiple times or concurrently. */
  async disconnect(): Promise<void> {
    this.generation++;
    // Snapshot and clear atomically so concurrent disconnect() calls never double-close
    // or emit duplicate journal events, and errors in one client never block others.
    const entries = Array.from(this.clients.entries());
    this.clients.clear();
    this.riskLevels.clear();

    await Promise.allSettled(
      entries.map(async ([name, client]) => {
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
        await client.disconnect().catch(() => {});
      }),
    );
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
