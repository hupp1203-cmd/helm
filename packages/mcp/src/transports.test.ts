// packages/mcp/src/transports.test.ts
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server as HttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient } from "./client.js";

/**
 * Minimal inline Node stdio MCP server script.
 * Writes >100KB to stderr on startup (tests stderr pipe draining so child
 * processes never deadlock) and supports initialize, tools/list, tools/call.
 */
const CHATTY_STDIO_SERVER_SCRIPT = `
const readline = require("node:readline");
// Write >100KB to stderr immediately — would deadlock if parent leaves stderr piped & unread
process.stderr.write("x".repeat(120 * 1024) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "chatty-stdio", version: "1.0.0" },
      },
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [{
          name: "echo",
          description: "Echo message",
          inputSchema: { type: "object", properties: { msg: { type: "string" } } },
        }],
      },
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    const text = String((msg.params && msg.params.arguments && msg.params.arguments.msg) || "");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: "stdio:" + text }] },
    }) + "\\n");
  }
});
`;

const HANGING_STDIO_SERVER_SCRIPT = `
const fs = require("node:fs");
if (process.env.HELM_MCP_TEST_PID_FILE) {
  fs.writeFileSync(process.env.HELM_MCP_TEST_PID_FILE, String(process.pid), "utf-8");
}
setInterval(() => {}, 10000);
`;

const SIGTERM_TRAPPING_STDIO_SERVER_SCRIPT = `
const fs = require("node:fs");
process.on("SIGTERM", () => {});
if (process.env.HELM_MCP_TEST_PID_FILE) {
  fs.writeFileSync(process.env.HELM_MCP_TEST_PID_FILE, String(process.pid), "utf-8");
}
setInterval(() => {}, 10000);
`;

function expectPidDead(pid: number): void {
  let errCode: string | undefined;
  try {
    process.kill(pid, 0);
  } catch (err) {
    errCode = (err as NodeJS.ErrnoException).code;
  }
  expect(errCode).toBe("ESRCH");
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

function listenServer(server: HttpServer): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: HttpServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

describe("MCP real transports lifecycle & cleanup", () => {
  const activeServers: HttpServer[] = [];
  const activeClients: McpClient[] = [];

  afterEach(async () => {
    while (activeClients.length > 0) {
      await activeClients.pop()!.disconnect().catch(() => {});
    }
    while (activeServers.length > 0) {
      await closeServer(activeServers.pop()!);
    }
  });

  it("stdio transport drains heavy stderr without deadlock and cleans up child process on disconnect", async () => {
    const client = new McpClient({
      name: "chatty-stdio",
      command: process.execPath,
      args: ["-e", CHATTY_STDIO_SERVER_SCRIPT],
      timeoutMs: 5_000,
    });
    activeClients.push(client);

    await client.connect({
      name: "chatty-stdio",
      command: process.execPath,
      args: ["-e", CHATTY_STDIO_SERVER_SCRIPT],
    });

    expect(client.available).toBe(true);
    expect(client.tools.map((t) => t.name)).toEqual(["echo"]);

    const res = await client.callTool("echo", { msg: "ok" });
    expect(res.isError).toBe(false);
    expect(res.content).toEqual([{ type: "text", text: "stdio:ok" }]);

    await client.disconnect();
    expect(client.available).toBe(false);
    // Second disconnect is idempotent
    await client.disconnect();
    expect(client.available).toBe(false);
  });

  it("stdio transport times out and cleans up hung child process on failed connect", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "helm-mcp-hung-"));
    const pidFile = join(tmpDir, "child.pid");
    try {
      const client = new McpClient({
        name: "hung-stdio",
        command: process.execPath,
        args: ["-e", HANGING_STDIO_SERVER_SCRIPT],
        env: { HELM_MCP_TEST_PID_FILE: pidFile },
        timeoutMs: 350,
      });
      activeClients.push(client);

      await expect(
        client.connect({
          name: "hung-stdio",
          command: process.execPath,
          args: ["-e", HANGING_STDIO_SERVER_SCRIPT],
          env: { HELM_MCP_TEST_PID_FILE: pidFile },
        }),
      ).rejects.toThrow(/timed out/i);

      expect(client.available).toBe(false);

      const childPid = Number.parseInt(readFileSync(pidFile, "utf-8").trim(), 10);
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expectPidDead(childPid);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("stdio transport escalates to SIGKILL when hung child traps SIGTERM on failed connect", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "helm-mcp-sigterm-"));
    const pidFile = join(tmpDir, "child.pid");
    try {
      const client = new McpClient({
        name: "stubborn-stdio",
        command: process.execPath,
        args: ["-e", SIGTERM_TRAPPING_STDIO_SERVER_SCRIPT],
        env: { HELM_MCP_TEST_PID_FILE: pidFile },
        timeoutMs: 350,
      });
      activeClients.push(client);

      await expect(
        client.connect({
          name: "stubborn-stdio",
          command: process.execPath,
          args: ["-e", SIGTERM_TRAPPING_STDIO_SERVER_SCRIPT],
          env: { HELM_MCP_TEST_PID_FILE: pidFile },
        }),
      ).rejects.toThrow(/timed out/i);

      expect(client.available).toBe(false);

      const childPid = Number.parseInt(readFileSync(pidFile, "utf-8").trim(), 10);
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expectPidDead(childPid);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("streamableHttp transport connects, executes tools, propagates JSON-RPC errors, and closes cleanly", async () => {
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method === "GET") {
        // Server does not offer standalone GET SSE stream
        res.writeHead(405);
        res.end();
        return;
      }
      if (req.method === "POST") {
        const body = JSON.parse(await readBody(req)) as {
          id?: number | string;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };

        if (body.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }

        if (body.method === "initialize") {
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "sess-1",
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "http-test", version: "1.0.0" },
              },
            }),
          );
          return;
        }

        if (body.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  {
                    name: "greet",
                    description: "Greet user",
                    inputSchema: { type: "object", properties: { name: { type: "string" } } },
                  },
                  {
                    name: "fail_rpc",
                    description: "Return JSON-RPC error",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              },
            }),
          );
          return;
        }

        if (body.method === "tools/call") {
          res.writeHead(200, { "content-type": "application/json" });
          if (body.params?.name === "fail_rpc") {
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                error: {
                  code: -32602,
                  message: "Invalid parameter value",
                  data: { field: "name", expected: "non-empty" },
                },
              }),
            );
            return;
          }
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                content: [{ type: "text", text: `hi ${body.params?.arguments?.name ?? ""}` }],
              },
            }),
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
    activeServers.push(server);
    const port = await listenServer(server);
    const url = `http://127.0.0.1:${port}/mcp`;

    const client = new McpClient({
      transport: "streamableHttp",
      name: "http-real",
      url,
      timeoutMs: 5_000,
    });
    activeClients.push(client);

    await client.connect({ transport: "streamableHttp", name: "http-real", url });
    expect(client.available).toBe(true);
    expect(client.transportType).toBe("streamableHttp");
    expect(client.tools.map((t) => t.name)).toEqual(["greet", "fail_rpc"]);

    const okRes = await client.callTool("greet", { name: "Ada" });
    expect(okRes.isError).toBe(false);
    expect(okRes.content).toEqual([{ type: "text", text: "hi Ada" }]);

    const errRes = await client.callTool("fail_rpc", {});
    expect(errRes.isError).toBe(true);
    expect(errRes.error).toEqual({
      code: -32602,
      message: "Invalid parameter value",
      data: { field: "name", expected: "non-empty" },
    });
    expect((errRes.content[0] as { text: string }).text).toContain("-32602");
    expect((errRes.content[0] as { text: string }).text).toContain('"field":"name"');
    // Application JSON-RPC error must NOT mark server unavailable
    expect(client.available).toBe(true);

    await client.disconnect();
    expect(client.available).toBe(false);
  });

  it("SSE transport connects, executes tools, and closes SSE stream cleanly on disconnect", async () => {
    let sseStream: ServerResponse | null = null;
    let sseClosed = false;

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method === "GET" && req.url === "/sse") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        sseStream = res;
        req.on("close", () => {
          sseClosed = true;
        });
        res.write("event: endpoint\ndata: /messages\n\n");
        return;
      }

      if (req.method === "POST" && req.url === "/messages") {
        const body = JSON.parse(await readBody(req)) as {
          id?: number | string;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        res.writeHead(202);
        res.end();

        if (body.id === undefined || !sseStream) return;
        let payload: Record<string, unknown> | null = null;
        if (body.method === "initialize") {
          payload = {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "sse-test", version: "1.0.0" },
            },
          };
        } else if (body.method === "tools/list") {
          payload = {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }],
            },
          };
        } else if (body.method === "tools/call") {
          payload = {
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "pong-sse" }] },
          };
        }
        if (payload) {
          sseStream.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        }
        return;
      }

      res.writeHead(404);
      res.end();
    });
    activeServers.push(server);
    const port = await listenServer(server);
    const url = `http://127.0.0.1:${port}/sse`;

    const client = new McpClient({
      transport: "sse",
      name: "sse-real",
      url,
      timeoutMs: 5_000,
    });
    activeClients.push(client);

    await client.connect({ transport: "sse", name: "sse-real", url });
    expect(client.available).toBe(true);
    expect(client.transportType).toBe("sse");

    const res = await client.callTool("ping", {});
    expect(res.isError).toBe(false);
    expect(res.content).toEqual([{ type: "text", text: "pong-sse" }]);

    await client.disconnect();
    expect(client.available).toBe(false);

    // Give the TCP FIN a brief moment to propagate to the local HTTP server
    await new Promise((r) => setTimeout(r, 50));
    expect(sseClosed).toBe(true);
  });

  it("SSE transport cleans up hanging EventSource when connect times out", async () => {
    let sseClosed = false;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.method === "GET" && req.url === "/sse-hang") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        req.on("close", () => {
          sseClosed = true;
        });
        // Never send `event: endpoint` — client connect should time out & close SSE stream
        res.write(": keep-alive\n\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    activeServers.push(server);
    const port = await listenServer(server);
    const url = `http://127.0.0.1:${port}/sse-hang`;

    const client = new McpClient({
      transport: "sse",
      name: "sse-hang",
      url,
      timeoutMs: 200,
    });
    activeClients.push(client);

    await expect(
      client.connect({ transport: "sse", name: "sse-hang", url }),
    ).rejects.toThrow(/timed out/i);
    expect(client.available).toBe(false);

    await new Promise((r) => setTimeout(r, 50));
    expect(sseClosed).toBe(true);
  });
});
