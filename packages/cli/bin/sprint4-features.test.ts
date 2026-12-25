import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = resolve(fileURLToPath(import.meta.url), "..");
const bin = resolve(__dirname, "..", "dist", "bin", "run.js");

interface CapturedRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

interface MockServer {
  baseUrl: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function runCliAsync(
  args: string[],
  opts: { input?: string; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn("node", [bin, ...args], {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => outChunks.push(c));
    child.stderr.on("data", (c: Buffer) => errChunks.push(c));
    child.on("error", reject);

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI timed out: node ${bin} ${args.join(" ")}`));
    }, opts.timeoutMs ?? 20000);

    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({
        status: code,
        stdout: Buffer.concat(outChunks).toString("utf-8"),
        stderr: Buffer.concat(errChunks).toString("utf-8"),
      });
    });

    if (opts.input !== undefined) {
      child.stdin.write(opts.input);
    }
    child.stdin.end();
  });
}

async function startCustomHttpServer(
  handler: (req: CapturedRequest, res: ServerResponse, callIndex: number) => void,
): Promise<MockServer> {
  const requests: CapturedRequest[] = [];
  let idx = 0;

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
      } catch {
        // ignore
      }
      const captured: CapturedRequest = { url: req.url ?? "", headers: req.headers, body };
      requests.push(captured);
      handler(captured, res, idx++);
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function writeAnthropicSse(
  res: ServerResponse,
  step: {
    text?: string;
    toolUses?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
    inputTokens?: number;
    outputTokens?: number;
  },
): void {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  res.write(
    sseEvent("message_start", {
      type: "message_start",
      message: {
        id: "msg_1",
        role: "assistant",
        usage: { input_tokens: step.inputTokens ?? 100, output_tokens: 1 },
      },
    }),
  );
  let blockIdx = 0;
  if (step.text) {
    res.write(
      sseEvent("content_block_start", {
        type: "content_block_start",
        index: blockIdx,
        content_block: { type: "text", text: "" },
      }),
    );
    res.write(
      sseEvent("content_block_delta", {
        type: "content_block_delta",
        index: blockIdx,
        delta: { type: "text_delta", text: step.text },
      }),
    );
    res.write(sseEvent("content_block_stop", { type: "content_block_stop", index: blockIdx }));
    blockIdx++;
  }
  for (const tu of step.toolUses ?? []) {
    res.write(
      sseEvent("content_block_start", {
        type: "content_block_start",
        index: blockIdx,
        content_block: { type: "tool_use", id: tu.id, name: tu.name, input: {} },
      }),
    );
    res.write(
      sseEvent("content_block_delta", {
        type: "content_block_delta",
        index: blockIdx,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(tu.input) },
      }),
    );
    res.write(sseEvent("content_block_stop", { type: "content_block_stop", index: blockIdx }));
    blockIdx++;
  }
  res.write(
    sseEvent("message_delta", {
      type: "message_delta",
      delta: { stop_reason: step.toolUses?.length ? "tool_use" : "end_turn" },
      usage: { output_tokens: step.outputTokens ?? 25 },
    }),
  );
  res.write(sseEvent("message_stop", { type: "message_stop" }));
  res.end();
}

describe("Sprint 4 CLI end-to-end integration", () => {
  const servers: MockServer[] = [];
  const dirs: string[] = [];

  const mkDir = (prefix: string): string => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("supports helm doctor --probe (ok & 401 failure without secret leakage) while keeping offline doctor unchanged", async () => {
    const secret = "sk-ant-top-secret-987654";
    const mock = await startCustomHttpServer((req, res) => {
      if (req.headers["x-api-key"] === secret) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "msg_probe", content: [{ type: "text", text: "p" }] }));
      } else {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: `Bad key ${String(req.headers["x-api-key"] ?? "")}` },
          }),
        );
      }
    });
    servers.push(mock);

    const ws = mkDir("helm-s4-doctor-");

    // 1. Offline doctor unchanged (no probe field)
    const offline = await runCliAsync([
      "doctor",
      "--json",
      `--workspace=${ws}`,
      `--sessions-dir=${join(ws, "s")}`,
    ]);
    expect(offline.status).toBe(0);
    const offlineJson = JSON.parse(offline.stdout) as Record<string, unknown>;
    expect("probe" in offlineJson).toBe(false);
    expect(mock.requests).toHaveLength(0);

    // 2. Online --probe OK (exit 0, normalized [1m] model, zero secret leakage)
    const okProbe = await runCliAsync([
      "doctor",
      "--probe",
      "--provider=anthropic",
      "--model=claude-sonnet-4[1m]",
      `--base-url=${mock.baseUrl}`,
      `--api-key=${secret}`,
      "--timeout=5000",
      "--json",
      `--workspace=${ws}`,
      `--sessions-dir=${join(ws, "s")}`,
    ]);
    expect(okProbe.status).toBe(0);
    expect(okProbe.stdout).not.toContain(secret);
    expect(okProbe.stderr).not.toContain(secret);
    const okJson = JSON.parse(okProbe.stdout) as {
      probe: { ok: boolean; provider: string; protocol: string; model: string; requestedModel: string; statusCode: number };
    };
    expect(okJson.probe).toMatchObject({
      ok: true,
      provider: "anthropic",
      protocol: "anthropic",
      model: "claude-sonnet-4",
      requestedModel: "claude-sonnet-4[1m]",
      statusCode: 200,
    });
    expect(mock.requests[0]?.url).toBe("/v1/messages");

    // 3. Online --probe failure (401 -> exit 1, errorCategory auth_failure, secret scrubbed)
    const badKey = "sk-ant-invalid-secret-111";
    const failProbe = await runCliAsync([
      "doctor",
      "--probe",
      "--provider=anthropic",
      `--base-url=${mock.baseUrl}`,
      `--api-key=${badKey}`,
      `--workspace=${ws}`,
      `--sessions-dir=${join(ws, "s")}`,
    ]);
    expect(failProbe.status).toBe(1);
    expect(failProbe.stdout).toContain("Probe:");
    expect(failProbe.stdout).toContain("HTTP 401");
    expect(failProbe.stdout).toContain("hint=");
    expect(failProbe.stdout).not.toContain(badKey);
    expect(failProbe.stderr).not.toContain(badKey);
  });

  it("supports helm eval --retries=<n> (including 0) and displays p50/p95 timing summary", async () => {
    const mock = await startCustomHttpServer((_req, res, callIdx) => {
      // First attempt fails JSON check; second attempt succeeds
      if (callIdx === 0) {
        writeAnthropicSse(res, { text: "not valid json" });
      } else {
        writeAnthropicSse(res, { text: '{"ok":true}' });
      }
    });
    servers.push(mock);

    const ws = mkDir("helm-s4-eval-");
    const suitePath = join(ws, "flaky-suite.json");
    writeFileSync(
      suitePath,
      JSON.stringify([
        {
          name: "flaky-json-case",
          userMessage: "Return JSON",
          assertions: [{ type: "json:valid" }],
        },
      ]),
    );

    const res = await runCliAsync([
      "eval",
      suitePath,
      "--provider=anthropic",
      "--api-key=sk-eval",
      `--base-url=${mock.baseUrl}`,
      "--retries=1",
    ]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("p50=");
    expect(res.stdout).toContain("p95=");
    expect(mock.requests).toHaveLength(2);

    // Verify --retries=0 is accepted cleanly on a passing scripted suite
    const scriptedSuite = join(ws, "ok-suite.json");
    writeFileSync(
      scriptedSuite,
      JSON.stringify([
        {
          name: "pass-case",
          script: [{ role: "assistant", content: "Ready" }],
          assertions: [{ type: "final:answer", contains: "Ready" }],
        },
      ]),
    );
    const zeroRetries = await runCliAsync(["eval", scriptedSuite, "--retries=0", "--json"]);
    expect(zeroRetries.status).toBe(0);
    const parsedZero = JSON.parse(zeroRetries.stdout) as {
      passedCases: number;
      p50DurationMs?: number;
      p95DurationMs?: number;
    };
    expect(parsedZero.passedCases).toBe(1);
    expect(typeof parsedZero.p50DurationMs).toBe("number");
    expect(typeof parsedZero.p95DurationMs).toBe("number");
  });

  it("rolls up subagent + parent token usage and costUsd cleanly in helm ask --subagent", async () => {
    // Call 0 (parent turn 0): invokes spawn_subagent
    // Call 1 (child turn 0): answers subagent task (input=1000, output=200)
    // Call 2 (parent turn 1): returns final answer (input=500, output=100)
    const mock = await startCustomHttpServer((_req, res, callIdx) => {
      if (callIdx === 0) {
        writeAnthropicSse(res, {
          toolUses: [
            {
              id: "tu_sub1",
              name: "spawn_subagent",
              input: { task: "Compute 2+2 and return 4" },
            },
          ],
          inputTokens: 400,
          outputTokens: 50,
        });
      } else if (callIdx === 1) {
        writeAnthropicSse(res, {
          text: "Subagent answer: 4",
          inputTokens: 1000,
          outputTokens: 200,
        });
      } else {
        writeAnthropicSse(res, {
          text: "Parent final answer: 4",
          inputTokens: 500,
          outputTokens: 100,
        });
      }
    });
    servers.push(mock);

    const ws = mkDir("helm-s4-subagent-");
    const askRes = await runCliAsync([
      "ask",
      "--provider=anthropic",
      "--api-key=sk-sub",
      `--base-url=${mock.baseUrl}`,
      "--model=claude-sonnet-4",
      "--non-interactive=auto-approve",
      "--subagent",
      "--subagent-timeout=15000",
      "--subagent-max-cost=1.0",
      `--workspace=${ws}`,
      `--sessions-dir=${join(ws, "sessions")}`,
      "--json",
      "Delegate 2+2 to a subagent",
    ]);

    expect(askRes.status).toBe(0);
    const payload = JSON.parse(askRes.stdout) as {
      response: string;
      toolCalls: string[];
      usage: { inputTokens: number; outputTokens: number; costUsd: number };
    };
    expect(payload.response).toBe("Parent final answer: 4");
    expect(payload.toolCalls).toContain("spawn_subagent");
    // Total tokens = parent (400+500=900 in, 50+100=150 out) + child (1000 in, 200 out)
    expect(payload.usage.inputTokens).toBe(1900);
    expect(payload.usage.outputTokens).toBe(350);
    expect(payload.usage.costUsd).toBeGreaterThan(0);
    // Exact claude-sonnet-4 pricing check: 1900 * $3/1M + 350 * $15/1M = $0.0057 + $0.00525 = $0.01095
    expect(payload.usage.costUsd).toBeCloseTo(0.01095, 5);
  });
});
