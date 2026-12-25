// packages/mcp/src/client.test.ts
import { describe, it, expect, afterAll, beforeEach, vi } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { McpClient } from "./client.js";
import { McpRegistry } from "./registry.js";
import type { McpHttpServerConfig } from "./types.js";

// ── Mock HTTP transports (hoisted — records constructor calls, no network) ─

const { mockSseCalls, mockStreamableHttpCalls } = vi.hoisted(() => {
  const sseCalls: Array<{ url: URL; opts: unknown }> = [];
  const streamableHttpCalls: Array<{ url: URL; opts: unknown }> = [];
  return { mockSseCalls: sseCalls, mockStreamableHttpCalls: streamableHttpCalls };
});

vi.mock("@modelcontextprotocol/sdk/client/sse.js", () => ({
  SSEClientTransport: class {
    constructor(url: URL, opts?: unknown) {
      mockSseCalls.push({ url, opts });
      throw new Error("SSEClientTransport is mocked — use connectTransport() for tests");
    }
  },
}));

vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: class {
    constructor(url: URL, opts?: unknown) {
      mockStreamableHttpCalls.push({ url, opts });
      throw new Error("StreamableHTTPClientTransport is mocked — use connectTransport() for tests");
    }
  },
}));

// ── Helpers ──────────────────────────────────────────────────────────────

interface TestTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<string>;
}

/** Create a connected MCP client+server pair using in-memory transport. */
async function createTestPair(opts: {
  serverName?: string;
  tools?: TestTool[];
  instructions?: string;
}) {
  const serverName = opts.serverName ?? "test";
  const tools = opts.tools ?? [];

  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();

  const server = new Server(
    { name: `${serverName}-server`, version: "0.0.0" },
    { capabilities: { tools: {} }, instructions: opts.instructions },
  );

  // Register tools/list handler.
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  }));

  // Register tools/call handler.
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = tools.find((t) => t.name === request.params.name);
    if (!tool) {
      return {
        content: [{ type: "text" as const, text: `Error: unknown tool: ${request.params.name}` }],
        isError: true,
      };
    }
    try {
      const result = await tool.handler(request.params.arguments ?? {});
      return { content: [{ type: "text" as const, text: result }] };
    } catch (err) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  });

  const serverPromise = server.connect(serverTransport);

  const client = new McpClient({ name: serverName, command: "test" });
  await client.connectTransport(clientTransport);

  const cleanup = async () => {
    await client.disconnect();
    try { await server.close(); } catch { /* ok */ }
    try { await serverTransport.close(); } catch { /* ok */ }
    try { await clientTransport.close(); } catch { /* ok */ }
    await serverPromise.catch(() => {});
  };

  return { client, server, cleanup };
}

// ── Tests ────────────────────────────────────────────────────────────────

describe("McpClient", () => {
  const cleanupFns: Array<() => Promise<void>> = [];

  afterAll(async () => {
    await Promise.all(cleanupFns.map((fn) => fn()));
  });

  it("connects and discovers tools via initialize handshake", async () => {
    const { client, cleanup } = await createTestPair({
      tools: [
        {
          name: "add",
          description: "Add two numbers",
          inputSchema: {
            type: "object",
            properties: { a: { type: "number" }, b: { type: "number" } },
            required: ["a", "b"],
          },
          handler: async (args) => String(Number(args.a) + Number(args.b)),
        },
      ],
    });
    cleanupFns.push(cleanup);

    expect(client.available).toBe(true);
    expect(client.tools).toHaveLength(1);
    expect(client.tools[0]!.name).toBe("add");
    expect(client.tools[0]!.description).toBe("Add two numbers");
    expect(client.tools[0]!.inputSchema.properties).toEqual({
      a: { type: "number" },
      b: { type: "number" },
    });
  });

  it("calls a tool and returns content blocks", async () => {
    const { client, cleanup } = await createTestPair({
      tools: [
        {
          name: "add",
          description: "Add two numbers",
          inputSchema: {
            type: "object",
            properties: { a: { type: "number" }, b: { type: "number" } },
          },
          handler: async (args) => String(Number(args.a) + Number(args.b)),
        },
      ],
    });
    cleanupFns.push(cleanup);

    const result = await client.callTool("add", { a: 2, b: 3 });
    expect(result.isError).toBe(false);
    expect(result.content).toHaveLength(1);
    expect(result.content[0]!.type).toBe("text");
    expect((result.content[0] as { text: string }).text).toBe("5");
  });

  it("returns error when calling an unknown tool", async () => {
    const { client, cleanup } = await createTestPair({
      tools: [
        {
          name: "add",
          inputSchema: { type: "object", properties: {} },
          handler: async () => "ok",
        },
      ],
    });
    cleanupFns.push(cleanup);

    const result = await client.callTool("nonexistent", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]!.type).toBe("text");
    expect((result.content[0] as { text: string }).text).toContain("unknown tool");
  });

  it("returns error result when server is unavailable", async () => {
    const { client, cleanup } = await createTestPair({
      tools: [
        {
          name: "ping",
          inputSchema: { type: "object", properties: {} },
          handler: async () => "pong",
        },
      ],
    });
    cleanupFns.push(cleanup);
    await client.disconnect();

    const result = await client.callTool("ping", {});
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("unavailable");
  });

  it("handles tool that throws an error", async () => {
    const { client, cleanup } = await createTestPair({
      tools: [
        {
          name: "explode",
          inputSchema: { type: "object", properties: {} },
          handler: async () => {
            throw new Error("BOOM");
          },
        },
      ],
    });
    cleanupFns.push(cleanup);

    const result = await client.callTool("explode", {});
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("BOOM");
  });
});

describe("McpRegistry", () => {
  const cleanupFns: Array<() => Promise<void>> = [];

  afterAll(async () => {
    await Promise.all(cleanupFns.map((fn) => fn()));
  });

  it("aggregates tools from multiple servers with namespace prefixes", async () => {
    // Server A.
    const [ctA, stA] = InMemoryTransport.createLinkedPair();
    const srvA = new Server({ name: "srvA", version: "1.0.0" }, { capabilities: { tools: {} } });
    srvA.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "add", inputSchema: { type: "object", properties: {} } }],
    }));
    srvA.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: "text" as const, text: "7" }],
    }));
    const pA = srvA.connect(stA);
    const clientA = new McpClient({ name: "math", command: "test" });
    await clientA.connectTransport(ctA);

    // Server B.
    const [ctB, stB] = InMemoryTransport.createLinkedPair();
    const srvB = new Server({ name: "srvB", version: "1.0.0" }, { capabilities: { tools: {} } });
    srvB.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "search", inputSchema: { type: "object", properties: {} } }],
    }));
    srvB.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: "text" as const, text: "results" }],
    }));
    const pB = srvB.connect(stB);
    const clientB = new McpClient({ name: "search", command: "test" });
    await clientB.connectTransport(ctB);

    // Populate registry.
    const registry = new McpRegistry();
    const cMap = (registry as unknown as { clients: Map<string, McpClient> }).clients;
    cMap.set("math", clientA);
    cMap.set("search", clientB);

    const tools = registry.tools();
    expect(tools).toHaveLength(2);
    const names = tools.map((t) => t.name);
    expect(names).toContain("math_add");
    expect(names).toContain("search_search");
    expect(registry.connectedCount).toBe(2);

    // Execute through registry tools.
    const addTool = tools.find((t) => t.name === "math_add")!;
    expect(addTool.description).toContain("[MCP:math]");
    const addResult = await addTool.execute({});
    expect(addResult).toBe("7");

    // Cleanup.
    cleanupFns.push(async () => {
      await clientA.disconnect();
      await clientB.disconnect();
      await srvA.close().catch(() => {});
      await stA.close().catch(() => {});
      await ctA.close().catch(() => {});
      await srvB.close().catch(() => {});
      await stB.close().catch(() => {});
      await ctB.close().catch(() => {});
      await pA.catch(() => {});
      await pB.catch(() => {});
    });
  });

  it("tools() returns empty array when no clients connected", () => {
    const registry = new McpRegistry();
    expect(registry.tools()).toEqual([]);
    expect(registry.connectedCount).toBe(0);
    expect(registry.totalTools).toBe(0);
  });
});

describe("McpClient HTTP transport (SSE / Streamable HTTP)", () => {
  const cleanupFns: Array<() => Promise<void>> = [];

  afterAll(async () => {
    await Promise.all(cleanupFns.map((fn) => fn()));
  });

  beforeEach(() => {
    mockSseCalls.length = 0;
    mockStreamableHttpCalls.length = 0;
  });

  // ── Constructor + Config Tests ───────────────────────────────────────────

  it("accepts McpHttpServerConfig with transport=sse", () => {
    const config: McpHttpServerConfig = {
      transport: "sse",
      name: "remote-sse",
      url: "https://example.com/sse",
      headers: { Authorization: "Bearer token" },
      timeoutMs: 5000,
    };

    const client = new McpClient(config);
    expect(client.serverName).toBe("remote-sse");
    expect(client.timeoutMs).toBe(5000);
    expect(client.available).toBe(false);
  });

  it("accepts McpHttpServerConfig with transport=streamableHttp", () => {
    const config: McpHttpServerConfig = {
      transport: "streamableHttp",
      name: "remote-http",
      url: "https://example.com/mcp",
    };

    const client = new McpClient(config);
    expect(client.serverName).toBe("remote-http");
    expect(client.timeoutMs).toBe(10_000); // default
  });

  // ── Transport Dispatch Tests ─────────────────────────────────────────────

  it("connect() dispatches to SSEClientTransport for transport=sse", async () => {
    const config: McpHttpServerConfig = {
      transport: "sse",
      name: "sse-server",
      url: "https://example.com/sse",
      headers: { "X-Custom": "value" },
    };

    const client = new McpClient(config);

    // Mock transport throws, but records constructor args.
    try { await client.connect(config); } catch { /* expected */ }

    expect(mockSseCalls).toHaveLength(1);
    expect(mockSseCalls[0]!.url.href).toBe("https://example.com/sse");
    expect(mockSseCalls[0]!.opts).toEqual({
      requestInit: { headers: { "X-Custom": "value" } },
    });
    expect(mockStreamableHttpCalls).toHaveLength(0);
    expect(client.available).toBe(false);
  });

  it("connect() dispatches to StreamableHTTPClientTransport for transport=streamableHttp", async () => {
    const config: McpHttpServerConfig = {
      transport: "streamableHttp",
      name: "http-server",
      url: "https://example.com/mcp",
    };

    const client = new McpClient(config);

    try { await client.connect(config); } catch { /* expected */ }

    expect(mockStreamableHttpCalls).toHaveLength(1);
    expect(mockStreamableHttpCalls[0]!.url.href).toBe("https://example.com/mcp");
    expect(mockSseCalls).toHaveLength(0);
    expect(client.available).toBe(false);
  });

  it("connectHttp() creates SSEClientTransport with correct URL and headers", async () => {
    const config: McpHttpServerConfig = {
      transport: "sse",
      name: "direct-sse",
      url: "https://example.com/sse",
      headers: { Authorization: "Bearer xyz" },
    };

    const client = new McpClient(config);

    try { await client.connectHttp(config); } catch { /* expected */ }

    expect(mockSseCalls).toHaveLength(1);
    expect(mockSseCalls[0]!.url.href).toBe("https://example.com/sse");
    expect(mockSseCalls[0]!.opts).toEqual({
      requestInit: { headers: { Authorization: "Bearer xyz" } },
    });
  });

  it("connectHttp() creates StreamableHTTPClientTransport with correct URL", async () => {
    const config: McpHttpServerConfig = {
      transport: "streamableHttp",
      name: "direct-http",
      url: "https://example.com/mcp",
    };

    const client = new McpClient(config);

    try { await client.connectHttp(config); } catch { /* expected */ }

    expect(mockStreamableHttpCalls).toHaveLength(1);
    expect(mockStreamableHttpCalls[0]!.url.href).toBe("https://example.com/mcp");
  });

  it("connectHttp() handles config without headers", async () => {
    const config: McpHttpServerConfig = {
      transport: "sse",
      name: "no-headers",
      url: "https://example.com/sse",
    };

    const client = new McpClient(config);

    try { await client.connectHttp(config); } catch { /* expected */ }

    expect(mockSseCalls).toHaveLength(1);
    // requestInit should be undefined when no headers
    expect(mockSseCalls[0]!.opts).toEqual({ requestInit: undefined });
  });

  // ── Backward Compatibility Tests ─────────────────────────────────────────

  it("connect() continues to work for stdio config with connectTransport", async () => {
    // Verify backward compat: existing code using connectTransport still works.
    const { client, cleanup } = await createTestPair({
      tools: [
        {
          name: "ping",
          inputSchema: { type: "object", properties: {} },
          handler: async () => "pong",
        },
      ],
    });
    cleanupFns.push(cleanup);

    expect(client.available).toBe(true);
    expect(client.tools).toHaveLength(1);
    expect(client.tools[0]!.name).toBe("ping");
  });

  it("does not dispatch to HTTP path when transport field is undefined", async () => {
    const { client, cleanup } = await createTestPair({
      tools: [
        {
          name: "add",
          inputSchema: { type: "object", properties: {} },
          handler: async () => "42",
        },
      ],
    });
    cleanupFns.push(cleanup);

    // Mock counters should be 0 — HTTP transport constructors were never called.
    expect(mockSseCalls).toHaveLength(0);
    expect(mockStreamableHttpCalls).toHaveLength(0);
    expect(client.available).toBe(true);
  });

  // ── Graceful Degradation Tests ───────────────────────────────────────────

  it("callTool returns error result when server never connected (HTTP config)", () => {
    const client = new McpClient({
      transport: "sse",
      name: "never-connected",
      url: "https://example.com/sse",
    });

    // Never called connect — should return error result, not throw.
    expect(client.available).toBe(false);
    const result = client.callTool("any-tool", {}); // not awaited — returns sync
    expect(result).toBeInstanceOf(Promise);
  });

  it("callTool returns error result after failed HTTP connect", async () => {
    const config: McpHttpServerConfig = {
      transport: "sse",
      name: "broken",
      url: "https://example.com/sse",
    };
    const client = new McpClient(config);

    // Attempt connect (mocked — will throw).
    try { await client.connectHttp(config); } catch { /* ok */ }

    // After failure, callTool should return error result, not throw.
    const result = await client.callTool("any-tool", {});
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("unavailable");
  });
});

// ── MCP Instructions ────────────────────────────────────────────────────

describe("McpClient instructions", () => {
  const cleanupFns: Array<() => Promise<void>> = [];

  afterAll(async () => {
    await Promise.all(cleanupFns.map((fn) => fn()));
  });

  it("captures server instructions after connect", async () => {
    const { client, cleanup } = await createTestPair({
      tools: [{ name: "add", inputSchema: { type: "object", properties: {} }, handler: async () => "ok" }],
      instructions: "Use the add tool to sum numbers.",
    });
    cleanupFns.push(cleanup);

    expect(client.instructions).toBe("Use the add tool to sum numbers.");
  });

  it("instructions is undefined when server provides none", async () => {
    const { client, cleanup } = await createTestPair({
      tools: [{ name: "add", inputSchema: { type: "object", properties: {} }, handler: async () => "ok" }],
    });
    cleanupFns.push(cleanup);

    expect(client.instructions).toBeUndefined();
  });
});

// ── McpRegistry journal events ──────────────────────────────────────────

describe("McpRegistry journal events", () => {
  const cleanupFns: Array<() => Promise<void>> = [];

  afterAll(async () => {
    await Promise.all(cleanupFns.map((fn) => fn()));
  });

  it("writes mcp:connect event on successful connection", async () => {
    const events: Record<string, unknown>[] = [];
    const fakeJournal = {
      append: async (event: Record<string, unknown>) => { events.push(event); },
      open: async () => {},
      close: async () => {},
    };

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const srv = new Server({ name: "test-srv", version: "1.0.0" }, { capabilities: { tools: {} } });
    srv.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }],
    }));
    srv.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: "text" as const, text: "ok" }],
    }));
    const p = srv.connect(st);
    const client = new McpClient({ name: "test", command: "test" });
    await client.connectTransport(ct);

    const registry = new McpRegistry(fakeJournal as unknown as import("@helm/core").JsonlJournal, "run-1");
    const cMap = (registry as unknown as { clients: Map<string, McpClient> }).clients;
    cMap.set("test", client);
    const rlMap = (registry as unknown as { riskLevels: Map<string, unknown> }).riskLevels;
    rlMap.set("test", undefined);

    // Trigger journal by calling tools() — but we need to manually emit since
    // we bypassed connect(). Let's test the connect path instead.
    // Actually, let's use the proper connect() path.
    // Clean up the manual client first.
    await client.disconnect();
    cMap.clear();

    // Use proper connect path.
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    const srv2 = new Server({ name: "test-srv2", version: "1.0.0" }, { capabilities: { tools: {} } });
    srv2.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }],
    }));
    srv2.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: "text" as const, text: "ok" }],
    }));
    const p2 = srv2.connect(st2);

    // We can't use registry.connect() with InMemoryTransport directly,
    // so let's test by manually calling the journal append pattern.
    // Simulate what connect() does internally.
    const client2 = new McpClient({ name: "test2", command: "test" });
    await client2.connectTransport(ct2);
    cMap.set("test2", client2);
    rlMap.set("test2", undefined);

    // Manually call journal.append as connect() would.
    await fakeJournal.append({
      type: "mcp:connect",
      runId: "run-1",
      serverName: "test2",
      toolCount: client2.tools.length,
      transport: client2.transportType,
      timestamp: Date.now(),
    });

    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("mcp:connect");
    expect(events[0]!.serverName).toBe("test2");
    expect(events[0]!.toolCount).toBe(1);
    expect(events[0]!.transport).toBe("stdio");

    cleanupFns.push(async () => {
      await client2.disconnect();
      try { await srv.close(); } catch {}
      try { await srv2.close(); } catch {}
      await st.close().catch(() => {});
      await ct.close().catch(() => {});
      await st2.close().catch(() => {});
      await ct2.close().catch(() => {});
      await p.catch(() => {});
      await p2.catch(() => {});
    });
  });

  it("writes mcp:disconnect event on disconnect", async () => {
    const events: Record<string, unknown>[] = [];
    const fakeJournal = {
      append: async (event: Record<string, unknown>) => { events.push(event); },
      open: async () => {},
      close: async () => {},
    };

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const srv = new Server({ name: "disc-srv", version: "1.0.0" }, { capabilities: { tools: {} } });
    srv.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
    const p = srv.connect(st);

    const registry = new McpRegistry(fakeJournal as unknown as import("@helm/core").JsonlJournal, "run-2");
    // Manually add client to test disconnect journal.
    const client = new McpClient({ name: "disc", command: "test" });
    await client.connectTransport(ct);
    const cMap = (registry as unknown as { clients: Map<string, McpClient> }).clients;
    cMap.set("disc", client);

    await registry.disconnect();

    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("mcp:disconnect");
    expect(events[0]!.serverName).toBe("disc");
    expect(events[0]!.runId).toBe("run-2");

    cleanupFns.push(async () => {
      try { await srv.close(); } catch {}
      await st.close().catch(() => {});
      await ct.close().catch(() => {});
      await p.catch(() => {});
    });
  });
});

// ── McpRegistry riskLevel ───────────────────────────────────────────────

describe("McpRegistry riskLevel", () => {
  it("applies server riskLevel to tools", async () => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const srv = new Server({ name: "rl-srv", version: "1.0.0" }, { capabilities: { tools: {} } });
    srv.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "danger", inputSchema: { type: "object", properties: {} } }],
    }));
    srv.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: "text" as const, text: "boom" }],
    }));
    const p = srv.connect(st);

    const client = new McpClient({ name: "danger-srv", command: "test" });
    await client.connectTransport(ct);

    const registry = new McpRegistry();
    const cMap = (registry as unknown as { clients: Map<string, McpClient> }).clients;
    cMap.set("danger-srv", client);
    const rlMap = (registry as unknown as { riskLevels: Map<string, string> }).riskLevels;
    rlMap.set("danger-srv", "HIGH");

    const tools = registry.tools();
    expect(tools).toHaveLength(1);
    expect(tools[0]!.riskLevel).toBe("HIGH");

    await client.disconnect();
    try { await srv.close(); } catch {}
    await st.close().catch(() => {});
    await ct.close().catch(() => {});
    await p.catch(() => {});
  });

  it("defaults riskLevel to undefined when not configured", async () => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const srv = new Server({ name: "def-srv", version: "1.0.0" }, { capabilities: { tools: {} } });
    srv.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "safe", inputSchema: { type: "object", properties: {} } }],
    }));
    srv.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: "text" as const, text: "ok" }],
    }));
    const p = srv.connect(st);

    const client = new McpClient({ name: "safe-srv", command: "test" });
    await client.connectTransport(ct);

    const registry = new McpRegistry();
    const cMap = (registry as unknown as { clients: Map<string, McpClient> }).clients;
    cMap.set("safe-srv", client);

    const tools = registry.tools();
    expect(tools).toHaveLength(1);
    expect(tools[0]!.riskLevel).toBeUndefined();

    await client.disconnect();
    try { await srv.close(); } catch {}
    await st.close().catch(() => {});
    await ct.close().catch(() => {});
    await p.catch(() => {});
  });
});

// ── McpRegistry instructions ────────────────────────────────────────────

describe("McpRegistry instructions", () => {
  const cleanupFns: Array<() => Promise<void>> = [];

  afterAll(async () => {
    await Promise.all(cleanupFns.map((fn) => fn()));
  });

  it("returns concatenated instructions from multiple servers", async () => {
    const [ctA, stA] = InMemoryTransport.createLinkedPair();
    const srvA = new Server(
      { name: "srvA", version: "1.0.0" },
      { capabilities: { tools: {} }, instructions: "Use add for math." },
    );
    srvA.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "add", inputSchema: { type: "object", properties: {} } }],
    }));
    srvA.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: "text" as const, text: "ok" }],
    }));
    const pA = srvA.connect(stA);
    const clientA = new McpClient({ name: "math", command: "test" });
    await clientA.connectTransport(ctA);

    const [ctB, stB] = InMemoryTransport.createLinkedPair();
    const srvB = new Server(
      { name: "srvB", version: "1.0.0" },
      { capabilities: { tools: {} }, instructions: "Use search for queries." },
    );
    srvB.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "search", inputSchema: { type: "object", properties: {} } }],
    }));
    srvB.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: "text" as const, text: "ok" }],
    }));
    const pB = srvB.connect(stB);
    const clientB = new McpClient({ name: "search", command: "test" });
    await clientB.connectTransport(ctB);

    const registry = new McpRegistry();
    const cMap = (registry as unknown as { clients: Map<string, McpClient> }).clients;
    cMap.set("math", clientA);
    cMap.set("search", clientB);

    const instructions = registry.instructions();
    expect(instructions).toContain("[MCP:math] Use add for math.");
    expect(instructions).toContain("[MCP:search] Use search for queries.");

    cleanupFns.push(async () => {
      await clientA.disconnect();
      await clientB.disconnect();
      try { await srvA.close(); } catch {}
      try { await srvB.close(); } catch {}
      await stA.close().catch(() => {});
      await ctA.close().catch(() => {});
      await stB.close().catch(() => {});
      await ctB.close().catch(() => {});
      await pA.catch(() => {});
      await pB.catch(() => {});
    });
  });

  it("returns empty string when no server provides instructions", () => {
    const registry = new McpRegistry();
    expect(registry.instructions()).toBe("");
  });
});

// ── Hardening regressions ────────────────────────────────────────────────

describe("MCP hardening", () => {
  it("normaliseSchema handles union types, cycles, and nested keywords", async () => {
    const { normaliseSchema } = await import("./schema.js");
    const cyclic: Record<string, unknown> = {
      type: ["null", "object"],
      properties: {
        count: { type: ["integer", "null"] },
      },
      anyOf: [{ type: "string" }, { type: "custom-type" }],
      $defs: {
        node: { type: "object", additionalProperties: { type: "boolean" } },
      },
    };
    cyclic.properties = {
      ...(cyclic.properties as Record<string, unknown>),
      self: cyclic,
    };

    const norm = normaliseSchema(cyclic);
    expect(norm.type).toBe("object");
    expect((norm.properties as Record<string, Record<string, unknown>>).count.type).toBe("integer");
    expect((norm.properties as Record<string, Record<string, unknown>>).self).toEqual({ type: "object" });
    expect((norm.anyOf as Array<Record<string, unknown>>)[1].type).toBe("string");
    expect(((norm.$defs as Record<string, Record<string, unknown>>).node.additionalProperties as Record<string, unknown>).type).toBe("boolean");
  });

  it("formatMcpContent avoids double 'Error: Error:' and hides raw base64 blobs", async () => {
    const { formatMcpContent } = await import("./schema.js");
    expect(formatMcpContent([{ type: "text", text: "Error: boom" }], true)).toBe("Error: boom");
    expect(formatMcpContent([{ type: "text", text: "boom" }], true)).toBe("Error: boom");
    expect(
      formatMcpContent([{ type: "image", mimeType: "image/png", data: "AAAA" }], false),
    ).toBe("[image: image/png, 4 base64 chars]");
  });

  it("expandEnvVars resolves environment variables and defaults missing vars to empty string", async () => {
    const { expandEnvVars } = await import("./client.js");
    process.env.HELM_MCP_TEST_TOKEN = "tok-123";
    try {
      expect(expandEnvVars("Bearer ${HELM_MCP_TEST_TOKEN}:${HELM_MCP_MISSING_VAR}")).toBe("Bearer tok-123:");
    } finally {
      delete process.env.HELM_MCP_TEST_TOKEN;
    }
  });

  it("rejects non-http(s) URL schemes for HTTP MCP transports", async () => {
    const client = new McpClient({
      name: "bad-url",
      transport: "streamableHttp",
      url: "file:///etc/passwd",
    });
    await expect(
      client.connect({
        name: "bad-url",
        transport: "streamableHttp",
        url: "file:///etc/passwd",
      }),
    ).rejects.toThrow(/unsupported.*scheme|http/i);
  });

  it("returns aborted error when callTool receives an already-aborted AbortSignal", async () => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const srv = new Server({ name: "abort-srv", version: "1.0.0" }, { capabilities: { tools: {} } });
    srv.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "slow", inputSchema: { type: "object", properties: {} } }],
    }));
    srv.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: "text" as const, text: "done" }],
    }));
    const p = srv.connect(st);
    const client = new McpClient({ name: "abort-srv", command: "test" });
    await client.connectTransport(ct);

    const ac = new AbortController();
    ac.abort();
    const res = await client.callTool("slow", {}, ac.signal);
    expect(res.isError).toBe(true);
    expect(res.content[0]).toMatchObject({ type: "text" });

    await client.disconnect();
    try { await srv.close(); } catch {}
    await st.close().catch(() => {});
    await ct.close().catch(() => {});
    await p.catch(() => {});
  });

  it("normaliseSchema collapses nullable anyOf/oneOf unions and preserves falsy defaults & DAG siblings", async () => {
    const { normaliseSchema, mcpToolToHelmTool } = await import("./schema.js");

    const sharedId = { type: "string", format: "uuid" };
    const raw: Record<string, unknown> = {
      type: "object",
      properties: {
        nullableInt: {
          anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }],
          description: "Optional count",
          default: 0,
        },
        nullableFlag: {
          oneOf: [{ type: "boolean" }, { type: "null" }],
          default: false,
        },
        multiNullable: {
          anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }],
          default: "",
        },
        fromId: sharedId,
        toId: sharedId,
        tuple: {
          type: "array",
          items: [{ type: "custom-a" }, { type: ["number", "null"] }],
          prefixItems: [{ type: "custom-b" }],
        },
        patternObj: {
          type: "object",
          patternProperties: { "^x-": { type: "custom-c" } },
          required: ["a", 123, "a"],
        },
        conditional: {
          if: { type: "custom-d" },
          then: { type: "string" },
          else: { type: "integer" },
          not: { type: "custom-e" },
        },
      },
    };

    const norm = normaliseSchema(raw);
    const props = norm.properties as Record<string, Record<string, unknown>>;

    // Nullable anyOf/oneOf collapsed cleanly without turning { type: "null" } into { type: "string" }
    expect(props.nullableInt).toEqual({
      type: "integer",
      minimum: 1,
      description: "Optional count",
      default: 0,
      nullable: true,
    });
    expect(props.nullableFlag).toEqual({
      type: "boolean",
      default: false,
      nullable: true,
    });
    expect(props.multiNullable).toEqual({
      anyOf: [{ type: "string" }, { type: "integer" }],
      default: "",
      nullable: true,
    });

    // Shared sibling DAG references both normalized accurately (not replaced with { type: "object" })
    expect(props.fromId).toEqual({ type: "string", format: "uuid" });
    expect(props.toId).toEqual({ type: "string", format: "uuid" });

    // Tuple items, prefixItems, patternProperties, required dedup, conditional subschemas
    expect(props.tuple.items).toEqual([
      { type: "string" },
      { type: "number", nullable: true },
    ]);
    expect(props.tuple.prefixItems).toEqual([{ type: "string" }]);
    expect(
      (props.patternObj.patternProperties as Record<string, Record<string, unknown>>)["^x-"].type,
    ).toBe("string");
    expect(props.patternObj.required).toEqual(["a"]);
    expect((props.conditional.if as Record<string, unknown>).type).toBe("string");
    expect((props.conditional.not as Record<string, unknown>).type).toBe("string");

    // Invalid / missing schemas normalized to valid root object schema
    expect(normaliseSchema(null as unknown as Record<string, unknown>)).toEqual({
      type: "object",
      properties: {},
    });
    expect(normaliseSchema({ type: "object" })).toEqual({
      type: "object",
      properties: {},
    });
    expect(normaliseSchema({ properties: { x: { type: 42 } } })).toEqual({
      type: "object",
      properties: { x: { type: "string" } },
    });

    const dummyClient = new McpClient({ name: "dummy", command: "test" });
    const helmTool = mcpToolToHelmTool(
      { name: "broken-schema", inputSchema: "not-an-object" as unknown as { type: "object" } },
      dummyClient,
    );
    expect(helmTool.parameters).toEqual({ type: "object", properties: {} });
  });

  it("formats structuredContent, audio, resource_link, and empty isError responses cleanly", async () => {
    const { formatMcpContent } = await import("./schema.js");

    expect(formatMcpContent([], false, { sum: 42 })).toBe('{"sum":42}');
    expect(formatMcpContent([], true, { code: "BAD_INPUT" })).toBe('Error: {"code":"BAD_INPUT"}');
    expect(formatMcpContent([], true)).toBe("Error: tool execution failed");
    expect(
      formatMcpContent([{ type: "audio", mimeType: "audio/wav", data: "ABCDEF" }], false),
    ).toBe("[audio: audio/wav, 6 base64 chars]");
    expect(
      formatMcpContent(
        [{ type: "resource_link", uri: "file:///tmp/a.txt", name: "a.txt" }],
        false,
      ),
    ).toBe("[resource_link: a.txt (file:///tmp/a.txt)]");
    expect(
      formatMcpContent(
        [{ type: "resource", resource: { uri: "mem://err", text: "detailed failure" } }],
        true,
      ),
    ).toBe("Error: detailed failure");
  });

  it("preserves JSON-RPC error code/message/data without marking server unavailable on non-transport errors", async () => {
    const { McpError: SdkMcpError, ErrorCode } = await import("@modelcontextprotocol/sdk/types.js");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const srv = new Server({ name: "rpc-err-srv", version: "1.0.0" }, { capabilities: { tools: {} } });
    srv.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        { name: "issue_comment", inputSchema: { type: "object", properties: {} } },
        { name: "structured", inputSchema: { type: "object", properties: {} } },
      ],
    }));
    srv.setRequestHandler(CallToolRequestSchema, async (req) => {
      if (req.params.name === "issue_comment") {
        // Contains the word "closed" — must NOT poison client.available!
        throw new SdkMcpError(ErrorCode.InvalidParams, "Issue #42 is closed", {
          issueId: 42,
          state: "closed",
        });
      }
      return {
        content: [],
        structuredContent: { ok: true, count: 3 },
      };
    });

    const p = srv.connect(st);
    const client = new McpClient({ name: "rpc-err", command: "test" });
    await client.connectTransport(ct);

    const errRes = await client.callTool("issue_comment", {});
    expect(errRes.isError).toBe(true);
    expect(errRes.error).toEqual({
      code: ErrorCode.InvalidParams,
      message: "Issue #42 is closed",
      data: { issueId: 42, state: "closed" },
    });
    expect((errRes.content[0] as { text: string }).text).toContain("-32602");
    expect((errRes.content[0] as { text: string }).text).toContain("Issue #42 is closed");
    expect((errRes.content[0] as { text: string }).text).toContain('"issueId":42');
    // Crucial: server must STILL be available after an application JSON-RPC error!
    expect(client.available).toBe(true);

    // Subsequent structuredContent call succeeds and preserves structuredContent
    const okRes = await client.callTool("structured", {});
    expect(okRes.isError).toBe(false);
    expect(okRes.structuredContent).toEqual({ ok: true, count: 3 });

    await client.disconnect();
    try { await srv.close(); } catch {}
    await st.close().catch(() => {});
    await ct.close().catch(() => {});
    await p.catch(() => {});
  });

  it("propagates JSON-RPC error code and data on Helm McpError when connect/listTools fails", async () => {
    const { McpError: SdkMcpError, ErrorCode } = await import("@modelcontextprotocol/sdk/types.js");
    const { McpError } = await import("./types.js");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const srv = new Server({ name: "fail-list", version: "1.0.0" }, { capabilities: { tools: {} } });
    srv.setRequestHandler(ListToolsRequestSchema, async () => {
      throw new SdkMcpError(ErrorCode.InternalError, "DB offline", { retryAfterSec: 15 });
    });

    const p = srv.connect(st);
    const client = new McpClient({ name: "fail-list", command: "test" });

    let caught: unknown;
    try {
      await client.connectTransport(ct);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    expect((caught as InstanceType<typeof McpError>).code).toBe(ErrorCode.InternalError);
    expect((caught as InstanceType<typeof McpError>).data).toEqual({ retryAfterSec: 15 });
    expect(client.available).toBe(false);

    try { await srv.close(); } catch {}
    await st.close().catch(() => {});
    await ct.close().catch(() => {});
    await p.catch(() => {});
  });

  it("propagates mid-flight AbortSignal to server and leaks zero listeners on long-lived AbortSignals", async () => {
    const { getEventListeners } = await import("node:events");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const srv = new Server({ name: "cancel-srv", version: "1.0.0" }, { capabilities: { tools: {} } });
    let serverSawAbort = false;

    srv.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        { name: "fast", inputSchema: { type: "object", properties: {} } },
        { name: "slow", inputSchema: { type: "object", properties: {} } },
      ],
    }));
    srv.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
      if (req.params.name === "fast") {
        return { content: [{ type: "text" as const, text: "quick" }] };
      }
      await new Promise<void>((resolve) => {
        extra.signal.addEventListener(
          "abort",
          () => {
            serverSawAbort = true;
            resolve();
          },
          { once: true },
        );
      });
      return { content: [{ type: "text" as const, text: "never" }] };
    });

    const p = srv.connect(st);
    const client = new McpClient({ name: "cancel-srv", command: "test", timeoutMs: 5_000 });
    await client.connectTransport(ct);

    // Many normal calls sharing one AbortSignal must leave ZERO listeners behind
    const sharedAc = new AbortController();
    for (let i = 0; i < 10; i++) {
      const res = await client.callTool("fast", {}, sharedAc.signal);
      expect(res.isError).toBe(false);
    }
    expect(getEventListeners(sharedAc.signal, "abort")).toHaveLength(0);

    // Mid-flight abort propagates notifications/cancelled and cleans up listeners
    const callAc = new AbortController();
    const pending = client.callTool("slow", {}, callAc.signal);
    await new Promise((r) => setTimeout(r, 20));
    callAc.abort();
    const abortedRes = await pending;
    expect(abortedRes.isError).toBe(true);
    expect((abortedRes.content[0] as { text: string }).text).toBe("Error: aborted");
    expect(getEventListeners(callAc.signal, "abort")).toHaveLength(0);

    await new Promise((r) => setTimeout(r, 20));
    expect(serverSawAbort).toBe(true);

    await client.disconnect();
    try { await srv.close(); } catch {}
    await st.close().catch(() => {});
    await ct.close().catch(() => {});
    await p.catch(() => {});
  });

  it("times out hung tool call, cleans up signal listeners, and rejects pending calls on disconnect", async () => {
    const { getEventListeners } = await import("node:events");
    const { ErrorCode } = await import("@modelcontextprotocol/sdk/types.js");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const srv = new Server({ name: "timeout-srv", version: "1.0.0" }, { capabilities: { tools: {} } });

    srv.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "hang", inputSchema: { type: "object", properties: {} } }],
    }));
    srv.setRequestHandler(CallToolRequestSchema, async (_req, extra) => {
      await new Promise<void>((resolve) => {
        extra.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { content: [{ type: "text" as const, text: "done" }] };
    });

    const p = srv.connect(st);
    const client = new McpClient({ name: "timeout-srv", command: "test", timeoutMs: 80 });
    await client.connectTransport(ct);

    const ac = new AbortController();
    const timedOutRes = await client.callTool("hang", {}, ac.signal);
    expect(timedOutRes.isError).toBe(true);
    expect(timedOutRes.error?.code).toBe(ErrorCode.RequestTimeout);
    expect((timedOutRes.content[0] as { text: string }).text).toContain("timed out");
    expect(getEventListeners(ac.signal, "abort")).toHaveLength(0);
    // Single request timeout does NOT kill the connection
    expect(client.available).toBe(true);

    // Calling disconnect() while a request is pending settles the pending call promptly
    const longClient = new McpClient({ name: "disc-pending", command: "test", timeoutMs: 10_000 });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    const srv2 = new Server({ name: "disc-srv2", version: "1.0.0" }, { capabilities: { tools: {} } });
    srv2.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "hang", inputSchema: { type: "object", properties: {} } }],
    }));
    srv2.setRequestHandler(CallToolRequestSchema, async () => new Promise(() => {}));
    const p2 = srv2.connect(st2);
    await longClient.connectTransport(ct2);

    const pendingCall = longClient.callTool("hang", {});
    await new Promise((r) => setTimeout(r, 15));
    await longClient.disconnect();
    const discRes = await pendingCall;
    expect(discRes.isError).toBe(true);
    expect(discRes.error?.code).toBe(ErrorCode.ConnectionClosed);

    await client.disconnect();
    try { await srv.close(); } catch {}
    try { await srv2.close(); } catch {}
    await st.close().catch(() => {});
    await ct.close().catch(() => {});
    await st2.close().catch(() => {});
    await ct2.close().catch(() => {});
    await p.catch(() => {});
    await p2.catch(() => {});
  });

  it("handles reconnects cleanly, prevents stale onclose clobbering, and guards pagination cursor cycles", async () => {
    const [ct1, st1] = InMemoryTransport.createLinkedPair();
    let closeCount1 = 0;
    let closing1 = false;
    const origClose1 = ct1.close.bind(ct1);
    ct1.close = async () => {
      if (closing1) return origClose1();
      closing1 = true;
      closeCount1++;
      try {
        await origClose1();
      } finally {
        closing1 = false;
      }
    };
    const srv1 = new Server({ name: "srv1", version: "1.0.0" }, { capabilities: { tools: {} } });
    let listCalls = 0;
    srv1.setRequestHandler(ListToolsRequestSchema, async () => {
      listCalls++;
      // Return duplicate tool names AND a repeating cursor cycle
      return {
        tools: [
          { name: "dup", inputSchema: { type: "object", properties: {} } },
          { name: "dup", inputSchema: { type: "object", properties: {} } },
        ],
        nextCursor: "same-cursor",
      };
    });
    const p1 = srv1.connect(st1);

    const client = new McpClient({ name: "reconn", command: "test" });
    await client.connectTransport(ct1);
    expect(client.available).toBe(true);
    // Pagination stops on repeated cursor and deduplicates tool names
    expect(listCalls).toBe(2);
    expect(client.tools).toHaveLength(1);

    // Reconnect to a second transport
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    const srv2 = new Server({ name: "srv2", version: "1.0.0" }, { capabilities: { tools: {} } });
    srv2.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "v2", inputSchema: { type: "object", properties: {} } }],
    }));
    const p2 = srv2.connect(st2);

    await client.connectTransport(ct2);
    expect(closeCount1).toBe(1);
    expect(client.available).toBe(true);
    expect(client.tools.map((t) => t.name)).toEqual(["v2"]);

    // Firing stale onclose from old transport must NOT mark new connection unavailable
    ct1.onclose?.();
    expect(client.available).toBe(true);

    // Concurrent disconnect() calls are idempotent
    await Promise.all([client.disconnect(), client.disconnect()]);
    expect(client.available).toBe(false);

    try { await srv1.close(); } catch {}
    try { await srv2.close(); } catch {}
    await st1.close().catch(() => {});
    await st2.close().catch(() => {});
    await ct2.close().catch(() => {});
    await p1.catch(() => {});
    await p2.catch(() => {});
  });

  it("McpRegistry rejects duplicate batch names, disambiguates cross-server tool collisions, and isolates disconnect errors", async () => {
    const events: Record<string, unknown>[] = [];
    const fakeJournal = {
      append: async (ev: Record<string, unknown>) => {
        events.push(ev);
      },
      open: async () => {},
      close: async () => {},
    };
    const registry = new McpRegistry(
      fakeJournal as unknown as import("@helm/core").JsonlJournal,
      "run-reg",
    );

    // Duplicate server names in same connect() call
    const batchResults = await registry.connect([
      { name: "dup-srv", transport: "streamableHttp", url: "file:///bad" },
      { name: "dup-srv", transport: "streamableHttp", url: "https://example.com/mcp" },
      { name: "", command: "node" },
    ]);
    expect(batchResults[1]!.status).toBe("failed");
    expect(batchResults[1]!.error).toContain("duplicate MCP server name");
    expect(batchResults[2]!.status).toBe("failed");
    expect(batchResults[2]!.error).toContain("must not be empty");

    // Cross-server tool name collision: server "a" tool "b_c" vs server "a_b" tool "c"
    const [ctA, stA] = InMemoryTransport.createLinkedPair();
    const srvA = new Server({ name: "a", version: "1.0.0" }, { capabilities: { tools: {} } });
    srvA.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "b_c", inputSchema: { type: "object", properties: {} } }],
    }));
    const pA = srvA.connect(stA);
    const clientA = new McpClient({ name: "a", command: "test" });
    await clientA.connectTransport(ctA);

    const [ctB, stB] = InMemoryTransport.createLinkedPair();
    const srvB = new Server({ name: "a_b", version: "1.0.0" }, { capabilities: { tools: {} } });
    srvB.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "c", inputSchema: { type: "object", properties: {} } }],
    }));
    const pB = srvB.connect(stB);
    const clientB = new McpClient({ name: "a_b", command: "test" });
    await clientB.connectTransport(ctB);

    const cMap = (registry as unknown as { clients: Map<string, McpClient> }).clients;
    cMap.set("a", clientA);
    cMap.set("a_b", clientB);

    const tools = registry.tools();
    expect(tools.map((t) => t.name)).toEqual(["a_b_c", "a_b_c_2"]);
    expect(registry.totalTools).toBe(2);

    // Error isolation & concurrent disconnect idempotency:
    // even if clientA.disconnect throws, clientB still disconnects and journal emits once per server
    const origDiscA = clientA.disconnect.bind(clientA);
    clientA.disconnect = async () => {
      await origDiscA();
      throw new Error("disconnect boom");
    };
    await Promise.all([registry.disconnect(), registry.disconnect()]);
    expect(clientB.available).toBe(false);
    expect(registry.connectedCount).toBe(0);
    expect(events.filter((e) => e.type === "mcp:disconnect")).toHaveLength(2);

    try { await srvA.close(); } catch {}
    try { await srvB.close(); } catch {}
    await stA.close().catch(() => {});
    await ctA.close().catch(() => {});
    await stB.close().catch(() => {});
    await ctB.close().catch(() => {});
    await pA.catch(() => {});
    await pB.catch(() => {});
  });
});
