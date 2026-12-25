import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionStore } from "../src/session-store.js";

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
  text?: string;
  toolUses?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
  stopReason?: "end_turn" | "tool_use";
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

      const step = steps[Math.min(idx, steps.length - 1)] ?? { text: "ok" };
      idx++;

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });

      res.write(
        sseEvent("message_start", {
          type: "message_start",
          message: {
            id: `msg_${idx}`,
            role: "assistant",
            usage: { input_tokens: 50, output_tokens: 1 },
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
          delta: { stop_reason: step.stopReason ?? (step.toolUses?.length ? "tool_use" : "end_turn") },
          usage: { output_tokens: 20 },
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

describe("Sprint 3 CLI & REPL end-to-end integration", () => {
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

  it("supports helm ask --schema with auto-retry on validation error, --response-format=json, --prompt-cache, and exit 1 on persistent failure", async () => {
    const ws = mkDir("helm-s3-schema-");
    const schemaPath = join(ws, "user.schema.json");
    writeFileSync(
      schemaPath,
      JSON.stringify({
        type: "object",
        required: ["name", "age"],
        properties: {
          name: { type: "string", minLength: 1 },
          age: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      }),
    );

    // 1. First turn invalid (missing age), auto-retry receives exact error and returns valid JSON
    const retryMock = await startMockAnthropicServer([
      { text: '{"name": "Ada"}' },
      { text: '{"name": "Ada", "age": 36}' },
    ]);
    servers.push(retryMock);

    const okRes = await runCliAsync([
      "ask",
      "--provider=anthropic",
      "--api-key=sk-test",
      `--base-url=${retryMock.baseUrl}`,
      "--prompt-cache",
      `--schema=${schemaPath}`,
      `--workspace=${ws}`,
      `--sessions-dir=${join(ws, "sessions")}`,
      "--json",
      "Return user info",
    ]);
    expect(okRes.status).toBe(0);
    const okPayload = JSON.parse(okRes.stdout) as {
      schemaValid: boolean;
      parsedJson: { name: string; age: number };
      error: string | null;
    };
    expect(okPayload.schemaValid).toBe(true);
    expect(okPayload.parsedJson).toEqual({ name: "Ada", age: 36 });
    expect(okPayload.error).toBeNull();
    // Verify --prompt-cache attached cache_control to Anthropic system block
    expect(Array.isArray(retryMock.requests[0]?.body.system)).toBe(true);
    expect(JSON.stringify(retryMock.requests[0]?.body.system)).toContain('"ephemeral"');
    // Verify corrective retry prompt carried exact validation error
    expect(retryMock.requests).toHaveLength(2);
    const retryMsgs = retryMock.requests[1]?.body.messages as Array<{ role: string; content: string }>;
    expect(retryMsgs[retryMsgs.length - 1]?.content).toContain('missing required property "age"');

    // 2. Persistent invalid JSON -> exits 1 with schemaValid: false and stderr diagnostics
    const failMock = await startMockAnthropicServer([
      { text: "not json at all" },
      { text: '{"name": "Ada", "age": "wrong-type"}' },
    ]);
    servers.push(failMock);

    const failRes = await runCliAsync([
      "ask",
      "--provider=anthropic",
      "--api-key=sk-test",
      `--base-url=${failMock.baseUrl}`,
      `--schema=${schemaPath}`,
      `--workspace=${ws}`,
      `--sessions-dir=${join(ws, "sessions")}`,
      "--json",
      "Return user info",
    ]);
    expect(failRes.status).toBe(1);
    const failPayload = JSON.parse(failRes.stdout) as {
      schemaValid: boolean;
      parsedJson: unknown;
      validationErrors: string[];
    };
    expect(failPayload.schemaValid).toBe(false);
    expect(failPayload.parsedJson).toBeNull();
    expect(failPayload.validationErrors.length).toBeGreaterThan(0);
    expect(failRes.stderr).toContain("structured output validation failed");

    // 3. --response-format=json accepts plain JSON object
    const jsonMock = await startMockAnthropicServer([{ text: '```json\n{"ok":true}\n```' }]);
    servers.push(jsonMock);
    const jsonRes = await runCliAsync([
      "ask",
      "--provider=anthropic",
      "--api-key=sk-test",
      `--base-url=${jsonMock.baseUrl}`,
      "--response-format=json",
      `--workspace=${ws}`,
      `--sessions-dir=${join(ws, "sessions")}`,
      "--json",
      "Reply JSON",
    ]);
    expect(jsonRes.status).toBe(0);
    const jsonPayload = JSON.parse(jsonRes.stdout) as {
      schemaValid: boolean;
      parsedJson: { ok: boolean };
    };
    expect(jsonPayload.schemaValid).toBe(true);
    expect(jsonPayload.parsedJson).toEqual({ ok: true });
  });

  it("supports REPL /undo, /history, --prompt-cache & --no-tool-stream in /config, and trailing backslash multiline input", async () => {
    const mock = await startMockAnthropicServer([
      {
        toolUses: [
          { id: "tu_w1", name: "write", input: { filePath: "demo.txt", content: "modified\n" } },
        ],
      },
      { text: "File updated!" },
      { text: "Received multiline!" },
    ]);
    servers.push(mock);

    const ws = mkDir("helm-s3-repl-");
    writeFileSync(join(ws, "demo.txt"), "original\n", "utf-8");

    const input = [
      "/config",
      "Edit demo file",
      "/undo",
      "line one \\",
      "line two",
      "/history 5",
      "/exit",
    ].join("\n") + "\n";

    const res = await runCliAsync(
      [
        "repl",
        "--provider=anthropic",
        "--api-key=sk-test",
        `--base-url=${mock.baseUrl}`,
        "--prompt-cache",
        "--no-tool-stream",
        "--non-interactive=auto-approve",
        `--workspace=${ws}`,
        `--sessions-dir=${join(ws, "sessions")}`,
        `--checkpoint-dir=${join(ws, "cp")}`,
      ],
      { input },
    );

    expect(res.status).toBe(0);
    // /config displays Prompt Cache & Tool Stream
    expect(res.stdout).toContain("Prompt Cache:   on");
    expect(res.stdout).toContain("Tool Stream:    off");
    // /undo restored demo.txt to original content
    expect(res.stdout).toContain("(code)");
    expect(readFileSync(join(ws, "demo.txt"), "utf-8")).toBe("original\n");
    // Trailing backslash joined two lines into one user message
    const lastReq = mock.requests[mock.requests.length - 1];
    expect(JSON.stringify(lastReq?.body.messages)).toContain("line one \\nline two");
    // /history listed recent prompts
    expect(res.stdout).toContain("Edit demo file");
    expect(res.stdout).toContain("/undo");
  });

  it("supports helm sessions search and helm sessions prune CLI commands", () => {
    const ws = mkDir("helm-s3-sessions-");
    const sessionsDir = join(ws, "sessions");
    const store = new SessionStore(sessionsDir);
    store.save({
      id: "sess-alpha",
      title: "Fix auth token",
      workspaceRoot: ws,
      provider: "anthropic",
      model: "claude-sonnet-4",
      createdAt: "2020-01-01T00:00:00.000Z",
      updatedAt: "2020-01-01T00:00:00.000Z",
      turnCount: 1,
      costUsd: 0.01,
      messages: [{ role: "user", content: "Rotate JWT secret" }],
    });
    store.save({
      id: "sess-beta",
      title: "Build dashboard",
      workspaceRoot: ws,
      provider: "anthropic",
      model: "claude-sonnet-4",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      turnCount: 2,
      costUsd: 0.02,
      messages: [{ role: "user", content: "Add telemetry chart" }],
    });

    const searchRes = spawnSync(
      "node",
      [bin, "sessions", "search", "telemetry", `--sessions-dir=${sessionsDir}`, "--json"],
      { encoding: "utf-8", timeout: 10000 },
    );
    expect(searchRes.status).toBe(0);
    const hits = JSON.parse(searchRes.stdout) as Array<{ id: string }>;
    expect(hits.map((h) => h.id)).toEqual(["sess-beta"]);

    const pruneRes = spawnSync(
      "node",
      [bin, "sessions", "prune", "--older-than=30", `--sessions-dir=${sessionsDir}`, "--json"],
      { encoding: "utf-8", timeout: 10000 },
    );
    expect(pruneRes.status).toBe(0);
    const pruned = JSON.parse(pruneRes.stdout) as { removed: string[]; kept: number };
    expect(pruned.removed).toEqual(["sess-alpha"]);
    expect(pruned.kept).toBe(1);
    expect(store.list().map((s) => s.id)).toEqual(["sess-beta"]);
  });

  it("supports helm replay compare and helm eval --provider=<live> with json:valid & json:has-keys", async () => {
    const ws = mkDir("helm-s3-inspect-");
    const baseJournal = join(ws, "base.jsonl");
    const candJournal = join(ws, "cand.jsonl");
    const now = Date.now();
    writeFileSync(
      baseJournal,
      [
        JSON.stringify({ type: "run:start", runId: "base-1", timestamp: now }),
        JSON.stringify({ type: "turn:start", runId: "base-1", turnIndex: 0, timestamp: now + 5 }),
        JSON.stringify({ type: "usage:record", runId: "base-1", provider: "anthropic", model: "claude-sonnet-4", inputTokens: 1000, outputTokens: 100, costUsd: 0.01, timestamp: now + 40 }),
        JSON.stringify({ type: "run:end", runId: "base-1", exitCode: 0, timestamp: now + 100 }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      candJournal,
      [
        JSON.stringify({ type: "run:start", runId: "cand-1", timestamp: now }),
        JSON.stringify({ type: "turn:start", runId: "cand-1", turnIndex: 0, timestamp: now + 5 }),
        JSON.stringify({ type: "usage:record", runId: "cand-1", provider: "anthropic", model: "claude-sonnet-4", inputTokens: 500, cachedTokens: 250, outputTokens: 80, costUsd: 0.005, timestamp: now + 30 }),
        JSON.stringify({ type: "run:end", runId: "cand-1", exitCode: 0, timestamp: now + 60 }),
      ].join("\n") + "\n",
    );

    // helm replay compare (markdown + --output + --json)
    const cmpOut = join(ws, "cmp.md");
    const cmpMd = spawnSync(
      "node",
      [bin, "replay", "compare", baseJournal, candJournal, `--output=${cmpOut}`],
      { encoding: "utf-8", timeout: 10000 },
    );
    expect(cmpMd.status).toBe(0);
    expect(existsSync(cmpOut)).toBe(true);
    const mdText = readFileSync(cmpOut, "utf-8");
    expect(mdText).toContain("base.jsonl");
    expect(mdText).toContain("cand.jsonl");

    const cmpJson = spawnSync(
      "node",
      [bin, "replay", "compare", baseJournal, candJournal, "--json"],
      { encoding: "utf-8", timeout: 10000 },
    );
    expect(cmpJson.status).toBe(0);
    const parsedCmp = JSON.parse(cmpJson.stdout) as {
      deltas: { totalCostUsd: { delta: number } };
    };
    expect(parsedCmp.deltas.totalCostUsd.delta).toBeCloseTo(-0.005, 6);

    // helm eval --provider=anthropic with json:valid + json:has-keys
    const evalMock = await startMockAnthropicServer([
      { text: '{"status":"ok","score":99}' },
    ]);
    servers.push(evalMock);

    const suitePath = join(ws, "live-suite.json");
    writeFileSync(
      suitePath,
      JSON.stringify([
        {
          name: "live-json-eval",
          userMessage: "Return status and score as JSON",
          assertions: [
            { type: "json:valid" },
            { type: "json:has-keys", expected: ["status", "score"] },
          ],
        },
      ]),
    );

    const evalRes = await runCliAsync([
      "eval",
      suitePath,
      "--provider=anthropic",
      "--api-key=sk-eval",
      `--base-url=${evalMock.baseUrl}`,
      "--prompt-cache",
      "--json",
    ]);
    expect(evalRes.status).toBe(0);
    const evalJson = JSON.parse(evalRes.stdout) as {
      passedCases: number;
      failedCases: number;
    };
    expect(evalJson.passedCases).toBe(1);
    expect(evalJson.failedCases).toBe(0);
    expect(evalMock.requests).toHaveLength(1);
    expect(JSON.stringify(evalMock.requests[0]?.body.messages)).toContain(
      "Return status and score as JSON",
    );
  });
});
