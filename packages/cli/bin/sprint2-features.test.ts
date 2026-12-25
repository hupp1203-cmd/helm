import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

interface AnthropicStep {
  thinking?: string;
  signature?: string;
  text?: string;
  toolUses?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
  stopReason?: "end_turn" | "tool_use" | "max_tokens";
  usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    output_tokens_details?: { thinking_tokens: number };
  };
}

async function startMockAnthropicServer(steps: AnthropicStep[]): Promise<MockServer> {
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
      requests.push({ url: req.url ?? "", headers: req.headers, body });

      const step = steps[Math.min(idx, steps.length - 1)] ?? { text: "ok", stopReason: "end_turn" };
      idx++;

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });

      const u = step.usage ?? { input_tokens: 100, output_tokens: 20 };
      res.write(
        sseEvent("message_start", {
          type: "message_start",
          message: {
            id: `msg_${idx}`,
            role: "assistant",
            usage: {
              input_tokens: u.input_tokens,
              cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
              cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
              output_tokens: 1,
            },
          },
        }),
      );

      let blockIdx = 0;
      if (step.thinking) {
        res.write(
          sseEvent("content_block_start", {
            type: "content_block_start",
            index: blockIdx,
            content_block: { type: "thinking", thinking: "" },
          }),
        );
        res.write(
          sseEvent("content_block_delta", {
            type: "content_block_delta",
            index: blockIdx,
            delta: { type: "thinking_delta", thinking: step.thinking },
          }),
        );
        if (step.signature) {
          res.write(
            sseEvent("content_block_delta", {
              type: "content_block_delta",
              index: blockIdx,
              delta: { type: "signature_delta", signature: step.signature },
            }),
          );
        }
        res.write(sseEvent("content_block_stop", { type: "content_block_stop", index: blockIdx }));
        blockIdx++;
      }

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
          delta: { stop_reason: step.stopReason ?? (step.toolUses?.length ? "tool_use" : "end_turn") },
          usage: {
            output_tokens: u.output_tokens,
            ...(u.output_tokens_details ? { output_tokens_details: u.output_tokens_details } : {}),
          },
        }),
      );
      res.write(sseEvent("message_stop", { type: "message_stop" }));
      res.end();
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

async function startMockOpenAINonStreamingServer(
  replies: Array<{ content: string; reasoning?: string }>,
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
      requests.push({ url: req.url ?? "", headers: req.headers, body });
      const r = replies[Math.min(idx, replies.length - 1)] ?? { content: "ok" };
      idx++;

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: `chatcmpl-ns-${idx}`,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: r.content,
                ...(r.reasoning ? { reasoning_content: r.reasoning } : {}),
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 25 },
        }),
      );
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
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

describe("Sprint 2 CLI & REPL end-to-end integration", () => {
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

  it("wires anthropic and cloudbase-anthropic presets end-to-end with cacheCreationTokens and /cost breakdown", async () => {
    const mock = await startMockAnthropicServer([
      {
        thinking: "Checking request...",
        signature: "sig_1",
        text: "Hello from Anthropic!",
        stopReason: "end_turn",
        usage: {
          input_tokens: 200,
          cache_read_input_tokens: 600,
          cache_creation_input_tokens: 300,
          output_tokens: 50,
          output_tokens_details: { thinking_tokens: 15 },
        },
      },
      {
        text: "Hello from CloudBase Anthropic!",
        stopReason: "end_turn",
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 400,
          cache_creation_input_tokens: 100,
          output_tokens: 40,
        },
      },
    ]);
    servers.push(mock);

    const ws = mkDir("helm-s2-ant-");

    // 1. helm ask --provider=anthropic (x-api-key header)
    const askRes = await runCliAsync([
      "ask",
      "--provider=anthropic",
      "--api-key=sk-ant-secret",
      `--base-url=${mock.baseUrl}`,
      "--model=claude-sonnet-4[1m]",
      `--workspace=${ws}`,
      `--sessions-dir=${join(ws, "sessions")}`,
      "--json",
      "Say hello",
    ]);
    expect(askRes.status).toBe(0);
    const parsed = JSON.parse(askRes.stdout) as {
      provider: string;
      model: string;
      response: string;
      usage: {
        inputTokens: number;
        outputTokens: number;
        cachedTokens: number;
        cacheCreationTokens?: number;
        reasoningTokens: number;
        costUsd: number;
      };
    };
    expect(parsed.provider).toBe("anthropic");
    expect(parsed.model).toBe("claude-sonnet-4");
    expect(parsed.response).toBe("Hello from Anthropic!");
    expect(parsed.usage.inputTokens).toBe(1100);
    expect(parsed.usage.cachedTokens).toBe(600);
    expect(parsed.usage.cacheCreationTokens).toBe(300);
    expect(parsed.usage.reasoningTokens).toBe(15);
    expect(parsed.usage.costUsd).toBeGreaterThan(0);
    expect(mock.requests[0]?.url).toBe("/v1/messages");
    expect(mock.requests[0]?.headers["x-api-key"]).toBe("sk-ant-secret");
    expect(mock.requests[0]?.headers["authorization"]).toBeUndefined();

    // 2. REPL --provider=cloudbase-anthropic (Authorization: Bearer header) + /cost + /model normalization
    const replRes = await runCliAsync(
      [
        "repl",
        "--provider=cloudbase-anthropic",
        "--api-key=cb-bearer-key",
        `--base-url=${mock.baseUrl}/v1/ai/cloudbase`,
        "--model=hy4-flash",
        `--workspace=${ws}`,
        `--sessions-dir=${join(ws, "sessions")}`,
        `--checkpoint-dir=${join(ws, "cp")}`,
      ],
      {
        input: "Hi CloudBase\n/cost\n/model hy4-flash[1m]\n/config\n/exit\n",
      },
    );
    expect(replRes.status).toBe(0);
    expect(replRes.stdout).toContain("Hello from CloudBase Anthropic!");
    expect(replRes.stdout).toContain("Cost Breakdown");
    expect(replRes.stdout).toContain("Cache");
    // /model normalized hy4-flash[1m] and updated Token Budget to 1000000
    expect(replRes.stdout).toContain("hy4-flash (raw: hy4-flash[1m])");
    expect(replRes.stdout).toContain("Token Budget:   1000000");
    expect(mock.requests[1]?.url).toBe("/v1/ai/cloudbase/v1/messages");
    expect(mock.requests[1]?.headers["authorization"]).toBe("Bearer cb-bearer-key");
    expect(mock.requests[1]?.headers["x-api-key"]).toBeUndefined();
  });

  it("supports --no-stream and --reasoning-effort without double-printing in REPL", async () => {
    const mock = await startMockOpenAINonStreamingServer([
      { content: "UNIQUE_NONSTREAM_REPLY_42", reasoning: "internal reasoning" },
    ]);
    servers.push(mock);

    const ws = mkDir("helm-s2-nostream-");
    const res = await runCliAsync(
      [
        "repl",
        "--provider=custom",
        "--api-key=test-key",
        `--base-url=${mock.baseUrl}`,
        "--model=o3-mini",
        "--no-stream",
        "--reasoning-effort=high",
        `--workspace=${ws}`,
        `--sessions-dir=${join(ws, "sessions")}`,
        `--checkpoint-dir=${join(ws, "cp")}`,
      ],
      { input: "Hello\n/exit\n" },
    );
    expect(res.status).toBe(0);
    expect(mock.requests[0]?.body.stream).toBe(false);
    expect(mock.requests[0]?.body.stream_options).toBeUndefined();
    expect(mock.requests[0]?.body.reasoning_effort).toBe("high");

    // Must appear ONCE (never double-printed!)
    const occurrences = res.stdout.match(/UNIQUE_NONSTREAM_REPLY_42/g) ?? [];
    expect(occurrences).toHaveLength(1);
  });

  it("enforces live /plan on|off blocking mutating tools while allowing read-only tools", async () => {
    const mock = await startMockAnthropicServer([
      // Turn 1 (plan on): model attempts write + read -> write blocked, read succeeds
      {
        toolUses: [
          { id: "tu_w1", name: "write", input: { filePath: "blocked.txt", content: "nope" } },
          { id: "tu_r1", name: "read", input: { filePath: "existing.txt" } },
        ],
      },
      { text: "Plan turn complete" },
      // Turn 2 (plan off): model calls write -> auto-approve restored, succeeds!
      {
        toolUses: [
          { id: "tu_w2", name: "write", input: { filePath: "allowed.txt", content: "ok!" } },
        ],
      },
      { text: "Write succeeded" },
    ]);
    servers.push(mock);

    const ws = mkDir("helm-s2-plan-");
    writeFileSync(join(ws, "existing.txt"), "hello world\n", "utf-8");

    const res = await runCliAsync(
      [
        "repl",
        "--provider=anthropic",
        "--api-key=test-key",
        `--base-url=${mock.baseUrl}`,
        "--non-interactive=auto-approve",
        `--workspace=${ws}`,
        `--sessions-dir=${join(ws, "sessions")}`,
        `--checkpoint-dir=${join(ws, "cp")}`,
      ],
      {
        input: "/plan on\n/config\nInspect and edit\n/plan off\n/config\nNow write\n/exit\n",
      },
    );

    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Plan mode: on (read-only tools only)");
    expect(res.stdout).toContain("Plan Mode:      on (read-only)");
    expect(res.stdout).toContain("Mode:           plan");
    expect(res.stdout).toContain("blocked by plan mode");
    expect(res.stdout).toContain("Plan mode: off (restored mode: auto-approve)");
    expect(existsSync(join(ws, "blocked.txt"))).toBe(false);
    expect(readFileSync(join(ws, "allowed.txt"), "utf-8")).toBe("ok!");
  });

  it("supports background bash tasks, bash_output, /bg commands, and clean shutdown killAll", async () => {
    const mock = await startMockAnthropicServer([
      {
        toolUses: [
          {
            id: "tu_bg1",
            name: "bash",
            input: { command: "echo bg-hello && sleep 10", background: true },
          },
        ],
      },
      {
        toolUses: [
          {
            id: "tu_bgout",
            name: "bash_output",
            input: { taskId: "bg-1", waitMs: 300 },
          },
        ],
      },
      { text: "Background task started and checked" },
    ]);
    servers.push(mock);

    const ws = mkDir("helm-s2-bg-");
    const res = await runCliAsync(
      [
        "repl",
        "--provider=anthropic",
        "--api-key=test-key",
        `--base-url=${mock.baseUrl}`,
        "--non-interactive=auto-approve",
        `--workspace=${ws}`,
        `--sessions-dir=${join(ws, "sessions")}`,
        `--checkpoint-dir=${join(ws, "cp")}`,
      ],
      {
        input: "Start bg server\n/bg list\n/bg output bg-1\n/bg kill bg-1\n/bg list\n/exit\n",
      },
    );

    expect(res.status).toBe(0);
    expect(res.stdout).toContain("started bg-1");
    expect(res.stdout).toContain("bg-1");
    expect(res.stdout).toContain("bg-hello");
    expect(res.stdout).toContain("Killed background task bg-1");
  });

  it("checkpoints all files touched by apply_patch (modify, create, delete) and restores cleanly via /rewind", async () => {
    const patch = [
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1 @@",
      "-original-a",
      "+patched-a",
      "--- /dev/null",
      "+++ b/b.txt",
      "@@ -0,0 +1 @@",
      "+created-b",
      "--- a/c.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-deleted-c",
    ].join("\n");

    const mock = await startMockAnthropicServer([
      {
        toolUses: [{ id: "tu_patch", name: "apply_patch", input: { patch } }],
      },
      { text: "Patch applied!" },
    ]);
    servers.push(mock);

    const ws = mkDir("helm-s2-patch-");
    const cpDir = join(ws, "cp");
    writeFileSync(join(ws, "a.txt"), "original-a\n", "utf-8");
    writeFileSync(join(ws, "c.txt"), "deleted-c\n", "utf-8");

    // Step 1: apply_patch runs and creates checkpoint; inspect checkpoint ID via /checkpoint list
    const step1 = await runCliAsync(
      [
        "repl",
        "--provider=anthropic",
        "--api-key=test-key",
        `--base-url=${mock.baseUrl}`,
        "--non-interactive=auto-approve",
        `--workspace=${ws}`,
        `--sessions-dir=${join(ws, "sessions")}`,
        `--checkpoint-dir=${cpDir}`,
      ],
      { input: "Apply the patch\n/checkpoint list\n/exit\n" },
    );

    expect(step1.status).toBe(0);
    expect(step1.stdout).toContain("3 files patched");
    expect(readFileSync(join(ws, "a.txt"), "utf-8")).toBe("patched-a\n");
    expect(readFileSync(join(ws, "b.txt"), "utf-8")).toBe("created-b\n");
    expect(existsSync(join(ws, "c.txt"))).toBe(false);

    // Extract the file_edit checkpoint ID (cp-003 typically) and verify /rewind restores ALL 3 files
    const cpMatch = step1.stdout.match(/(cp-\d+)\s+\[file_edit\]/);
    expect(cpMatch).toBeTruthy();
    const fileEditCpId = cpMatch![1]!;

    // Re-run in a single session with /rewind immediately after applying patch so session-scoped checkpoints match
    const ws2 = mkDir("helm-s2-patch-rw-");
    writeFileSync(join(ws2, "a.txt"), "original-a\n", "utf-8");
    writeFileSync(join(ws2, "c.txt"), "deleted-c\n", "utf-8");
    const mock2 = await startMockAnthropicServer([
      { toolUses: [{ id: "tu_patch2", name: "apply_patch", input: { patch } }] },
      { text: "Patched!" },
    ]);
    servers.push(mock2);

    const step2 = await runCliAsync(
      [
        "repl",
        "--provider=anthropic",
        "--api-key=test-key",
        `--base-url=${mock2.baseUrl}`,
        "--non-interactive=auto-approve",
        `--workspace=${ws2}`,
        `--sessions-dir=${join(ws2, "sessions")}`,
        `--checkpoint-dir=${join(ws2, "cp")}`,
      ],
      { input: `Apply the patch\n/rewind ${fileEditCpId} 3\n/exit\n` },
    );

    expect(step2.status).toBe(0);
    expect(step2.stdout).toContain(`Restored ${fileEditCpId} (code)`);
    expect(readFileSync(join(ws2, "a.txt"), "utf-8")).toBe("original-a\n");
    expect(existsSync(join(ws2, "b.txt"))).toBe(false);
    expect(readFileSync(join(ws2, "c.txt"), "utf-8")).toBe("deleted-c\n");
  });

  it("supports /retry rolling back history and re-running the last prompt (and clearing on /clear)", async () => {
    const mock = await startMockAnthropicServer([
      { text: "FIRST_ATTEMPT_RESPONSE" },
      { text: "RETRIED_RESPONSE_BETTER" },
    ]);
    servers.push(mock);

    const ws = mkDir("helm-s2-retry-");
    const res = await runCliAsync(
      [
        "repl",
        "--provider=anthropic",
        "--api-key=test-key",
        `--base-url=${mock.baseUrl}`,
        `--workspace=${ws}`,
        `--sessions-dir=${join(ws, "sessions")}`,
        `--checkpoint-dir=${join(ws, "cp")}`,
      ],
      { input: "/retry\nExplain quantum\n/retry\n/clear\n/retry\n/exit\n" },
    );

    expect(res.status).toBe(0);
    expect(res.stdout).toContain("FIRST_ATTEMPT_RESPONSE");
    expect(res.stdout).toContain("Retrying last prompt");
    expect(res.stdout).toContain("RETRIED_RESPONSE_BETTER");
    // Second API request should NOT contain FIRST_ATTEMPT_RESPONSE in history (rolled back!)
    expect(JSON.stringify(mock.requests[1]?.body.messages)).not.toContain("FIRST_ATTEMPT_RESPONSE");
    expect(JSON.stringify(mock.requests[1]?.body.messages)).toContain("Explain quantum");
    // Two "Nothing to retry." messages: before first prompt and after /clear
    expect((res.stdout.match(/Nothing to retry\./g) ?? []).length).toBe(2);
  });

  it("enforces --tool-timeout in ask and displays it in REPL /config", async () => {
    const mock = await startMockAnthropicServer([
      {
        toolUses: [{ id: "tu_slow", name: "bash", input: { command: "sleep 5" } }],
      },
      { text: "Handled timeout" },
    ]);
    servers.push(mock);

    const ws = mkDir("helm-s2-tooltimeout-");
    const askRes = await runCliAsync([
      "ask",
      "--provider=anthropic",
      "--api-key=test-key",
      `--base-url=${mock.baseUrl}`,
      "--non-interactive=auto-approve",
      "--tool-timeout=150",
      `--workspace=${ws}`,
      `--sessions-dir=${join(ws, "sessions")}`,
      "--json",
      "Run slow command",
    ]);
    expect(askRes.status).toBe(0);
    // The second request's tool_result should contain the tool timeout error
    const req2Messages = JSON.stringify(mock.requests[1]?.body.messages ?? []);
    expect(req2Messages).toContain('timed out after 150ms');

    const replRes = await runCliAsync(
      [
        "repl",
        "--provider=scripted",
        "--tool-timeout=2500",
        `--workspace=${ws}`,
        `--sessions-dir=${join(ws, "sessions")}`,
        `--checkpoint-dir=${join(ws, "cp")}`,
      ],
      { input: "/config\n/exit\n" },
    );
    expect(replRes.status).toBe(0);
    expect(replRes.stdout).toContain("Tool Timeout:   2500ms");
  });

  it("supports helm replay --export=md|html [--output] and helm eval --markdown [--output]", async () => {
    const ws = mkDir("helm-s2-export-");
    const journalPath = join(ws, "sample.jsonl");
    const now = Date.now();
    writeFileSync(
      journalPath,
      [
        JSON.stringify({ type: "run:start", runId: "r-exp", timestamp: now }),
        JSON.stringify({ type: "turn:start", runId: "r-exp", turnIndex: 0, timestamp: now + 5 }),
        JSON.stringify({
          type: "tool:call",
          runId: "r-exp",
          turnIndex: 0,
          toolName: "read",
          toolCallId: "tc1",
          args: { filePath: "a.ts" },
          timestamp: now + 10,
        }),
        JSON.stringify({
          type: "tool:result",
          runId: "r-exp",
          turnIndex: 0,
          toolName: "read",
          toolCallId: "tc1",
          output: "ok",
          timestamp: now + 35,
        }),
        JSON.stringify({ type: "turn:end", runId: "r-exp", turnIndex: 0, timestamp: now + 40 }),
        JSON.stringify({ type: "run:end", runId: "r-exp", exitCode: 0, timestamp: now + 50 }),
        "{not valid json", // triggers warning -> must go to stderr, NOT corrupt HTML stdout!
      ].join("\n") + "\n",
    );

    const mdRes = spawnSync("node", [bin, "replay", journalPath, "--export=md"], {
      encoding: "utf-8",
      timeout: 10000,
    });
    expect(mdRes.status).toBe(0);
    expect(mdRes.stdout).toContain("# Helm Execution Report");
    expect(mdRes.stdout).toContain("| `read` |");
    expect(mdRes.stderr).toContain("[warn]");

    const htmlOut = join(ws, "out", "report.html");
    const htmlRes = spawnSync(
      "node",
      [bin, "replay", journalPath, "--export=html", `--output=${htmlOut}`],
      { encoding: "utf-8", timeout: 10000 },
    );
    expect(htmlRes.status).toBe(0);
    expect(htmlRes.stdout.trim()).toBe("");
    expect(htmlRes.stderr).toContain("[warn]");
    const htmlContent = readFileSync(htmlOut, "utf-8");
    expect(htmlContent).toContain("<!DOCTYPE html>");
    expect(htmlContent).toContain("r-exp");

    // helm eval --markdown (stdout + --output)
    const suitePath = join(ws, "suite.json");
    writeFileSync(
      suitePath,
      JSON.stringify([
        {
          name: "eval-md-case",
          script: [{ role: "assistant", content: "Ready" }],
          assertions: [{ type: "final:answer", contains: "Ready" }],
        },
      ]),
    );
    const evalMd = spawnSync("node", [bin, "eval", suitePath, "--markdown"], {
      encoding: "utf-8",
      timeout: 10000,
    });
    expect(evalMd.status).toBe(0);
    expect(evalMd.stdout).toContain("eval-md-case");
    expect(evalMd.stdout).toContain("|");

    const evalOut = join(ws, "out", "eval.md");
    const evalFileRes = spawnSync(
      "node",
      [bin, "eval", suitePath, "--markdown", `--output=${evalOut}`],
      { encoding: "utf-8", timeout: 10000 },
    );
    expect(evalFileRes.status).toBe(0);
    expect(evalFileRes.stdout.trim()).toBe("");
    expect(readFileSync(evalOut, "utf-8")).toContain("eval-md-case");
  });

  it("reports anthropic/cloudbase-anthropic in doctor, rejects empty numeric flags, and exits 124 on batch timeout", () => {
    const ws = mkDir("helm-s2-misc-");
    const doc = spawnSync(
      "node",
      [bin, "doctor", "--json", `--workspace=${ws}`, `--sessions-dir=${join(ws, "s")}`],
      {
        encoding: "utf-8",
        timeout: 10000,
        env: {
          ...process.env,
          ANTHROPIC_API_KEY: "sk-ant-ok",
          CLOUDBASE_API_KEY: "cb-ok",
          CLOUDBASE_ENV_ID: "env-ok",
        },
      },
    );
    expect(doc.status).toBe(0);
    const report = JSON.parse(doc.stdout) as {
      providers: Record<string, { configured: boolean }>;
    };
    expect(report.providers.anthropic?.configured).toBe(true);
    expect(report.providers["cloudbase-anthropic"]?.configured).toBe(true);

    // Reject empty --retries= and --turn-delay-ms=
    const badRetries = spawnSync("node", [bin, "repl", "--retries="], {
      input: "/exit\n",
      encoding: "utf-8",
      timeout: 10000,
    });
    expect(badRetries.status).toBe(1);
    expect(badRetries.stderr).toContain("Invalid --retries");

    const badDelay = spawnSync(
      "node",
      [
        bin,
        "run",
        resolve(__dirname, "..", "fixtures/tools.json"),
        resolve(__dirname, "..", "fixtures/script.jsonl"),
        resolve(__dirname, "..", "fixtures/perms.json"),
        "--turn-delay-ms=",
      ],
      { encoding: "utf-8", timeout: 10000 },
    );
    expect(badDelay.status).toBe(1);
    expect(badDelay.stderr).toContain("Invalid --turn-delay-ms");

    // Batch run exits 124 (EXIT_TIMEOUT) on --timeout cancellation
    const timedOutBatch = spawnSync(
      "node",
      [
        bin,
        "run",
        resolve(__dirname, "..", "fixtures/tools.json"),
        resolve(__dirname, "..", "fixtures/script.jsonl"),
        resolve(__dirname, "..", "fixtures/perms.json"),
        "batch-timeout-check",
        "--turn-delay-ms=500",
        "--timeout=50",
      ],
      { encoding: "utf-8", timeout: 10000 },
    );
    expect(timedOutBatch.status).toBe(124);
  });
});
