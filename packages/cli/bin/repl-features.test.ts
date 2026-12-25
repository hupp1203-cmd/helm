import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { spawnSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionStore } from "../src/session-store.js";

const __dirname = resolve(fileURLToPath(import.meta.url), "..");
const bin = resolve(__dirname, "..", "dist", "bin", "run.js");

interface MockSseStep {
  reasoning?: string[];
  text?: string[];
  toolCalls?: Array<{
    index: number;
    id: string;
    name: string;
    arguments: string;
  }>;
  finishReason?: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_tokens_details?: { cached_tokens: number };
    completion_tokens_details?: { reasoning_tokens: number };
  };
}

interface MockServerHandle {
  url: string;
  requests: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

async function startMockOpenAIServer(steps: MockSseStep[]): Promise<MockServerHandle> {
  const requests: Array<Record<string, unknown>> = [];
  let stepIdx = 0;

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
        requests.push(body);
      } catch {
        requests.push({});
      }

      const step = steps[Math.min(stepIdx, steps.length - 1)] ?? { text: ["ok"], finishReason: "stop" };
      stepIdx++;

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });

      const sendChunk = (payload: Record<string, unknown>) => {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      const id = `chatcmpl-mock-${stepIdx}`;
      for (const r of step.reasoning ?? []) {
        sendChunk({
          id,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { reasoning_content: r }, finish_reason: null }],
        });
      }
      for (const t of step.text ?? []) {
        sendChunk({
          id,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { content: t }, finish_reason: null }],
        });
      }
      if (step.toolCalls && step.toolCalls.length > 0) {
        sendChunk({
          id,
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: step.toolCalls.map((tc) => ({
                  index: tc.index,
                  id: tc.id,
                  type: "function",
                  function: { name: tc.name, arguments: tc.arguments },
                })),
              },
              finish_reason: null,
            },
          ],
        });
      }
      sendChunk({
        id,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: step.finishReason ?? "stop" }],
      });
      if (step.usage) {
        sendChunk({
          id,
          object: "chat.completion.chunk",
          choices: [],
          usage: step.usage,
        });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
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
    }, opts.timeoutMs ?? 15000);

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

describe("Wave 2 CLI & REPL integration", () => {
  const servers: MockServerHandle[] = [];
  const tempDirs: string[] = [];

  const mkDir = (prefix: string): string => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(d);
    return d;
  };

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("supports cloudbase & custom presets in helm ask with [1m] normalization, --max-tokens, real costUsd, and single usage:record", async () => {
    const mock = await startMockOpenAIServer([
      {
        reasoning: ["thinking..."],
        text: ["Hello from cloudbase!"],
        finishReason: "stop",
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 500,
          prompt_tokens_details: { cached_tokens: 200 },
          completion_tokens_details: { reasoning_tokens: 100 },
        },
      },
      {
        text: ["Hello from custom!"],
        finishReason: "stop",
        usage: {
          prompt_tokens: 400,
          completion_tokens: 200,
        },
      },
    ]);
    servers.push(mock);

    const ws = mkDir("helm-ask-cb-");
    const sessionsDir = join(ws, "sessions");

    const cbRes = await runCliAsync([
      "ask",
      "--provider=cloudbase",
      "--api-key=test-cb-key",
      `--base-url=${mock.url}`,
      "--model=hy4-flash[1m]",
      "--max-tokens=2048",
      "--budget-mode=context-window",
      `--workspace=${ws}`,
      `--sessions-dir=${sessionsDir}`,
      "--json",
      "Say hi",
    ]);

    expect(cbRes.status).toBe(0);
    const payload = JSON.parse(cbRes.stdout) as {
      provider: string;
      model: string;
      response: string;
      truncated: boolean;
      error: string | null;
      usage: {
        inputTokens: number;
        outputTokens: number;
        cachedTokens: number;
        reasoningTokens: number;
        costUsd: number;
      };
    };
    expect(payload.provider).toBe("cloudbase");
    expect(payload.model).toBe("hy4-flash");
    expect(payload.response).toBe("Hello from cloudbase!");
    expect(payload.truncated).toBe(false);
    expect(payload.error).toBeNull();
    expect(payload.usage.inputTokens).toBe(1000);
    expect(payload.usage.outputTokens).toBe(500);
    expect(payload.usage.cachedTokens).toBe(200);
    expect(payload.usage.reasoningTokens).toBe(100);
    expect(payload.usage.costUsd).toBeGreaterThan(0);

    // Request sent to API must strip [1m] and pass max_tokens=2048
    expect(mock.requests[0]?.model).toBe("hy4-flash");
    expect(mock.requests[0]?.max_tokens).toBe(2048);

    // Custom preset in stream-json mode: exactly 1 usage:record with provider + costUsd > 0
    const customRes = await runCliAsync([
      "ask",
      "--provider=custom",
      `--base-url=${mock.url}`,
      "--model=deepseek-chat",
      `--workspace=${ws}`,
      `--sessions-dir=${sessionsDir}`,
      "--output-format=stream-json",
      "Ping",
    ]);
    expect(customRes.status).toBe(0);
    const events = customRes.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const usageEvents = events.filter((e) => e.type === "usage:record");
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]?.provider).toBe("custom");
    expect(Number(usageEvents[0]?.costUsd)).toBeGreaterThan(0);

    const askResult = events.find((e) => e.type === "ask:result") as {
      usage?: { costUsd: number };
      truncated?: boolean;
    };
    expect(askResult?.usage?.costUsd).toBeGreaterThan(0);
    expect(askResult?.truncated).toBe(false);
  });

  it("handles finish_reason=length (partial vs empty) and avoids stale resumed responses on ask failure", async () => {
    const mock = await startMockOpenAIServer([
      // 1. Successful turn (saved to session)
      {
        text: ["Prior successful answer"],
        finishReason: "stop",
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      },
      // 2. Resumed turn fails with empty truncated response -> must NOT return prior answer!
      {
        reasoning: ["exhausted thinking"],
        text: [],
        finishReason: "length",
        usage: { prompt_tokens: 120, completion_tokens: 100 },
      },
      // 3. Partial truncated response in text mode -> exits 0, stdout has partial text, stderr warns
      {
        text: ["Partial answer cut off"],
        finishReason: "length",
        usage: { prompt_tokens: 100, completion_tokens: 100 },
      },
      // 4. Empty truncated response in text mode with --show-thinking -> exits 1, stderr flushes newline before Error:
      {
        reasoning: ["still thinking"],
        text: [],
        finishReason: "length",
        usage: { prompt_tokens: 100, completion_tokens: 100 },
      },
    ]);
    servers.push(mock);

    const ws = mkDir("helm-ask-trunc-");
    const sessionsDir = join(ws, "sessions");
    const commonFlags = [
      "--provider=custom",
      `--base-url=${mock.url}`,
      "--model=deepseek-chat",
      `--workspace=${ws}`,
      `--sessions-dir=${sessionsDir}`,
      "--retries=0",
    ];

    // Turn 1: saves "Prior successful answer"
    const r1 = await runCliAsync(["ask", ...commonFlags, "--json", "First"]);
    expect(r1.status).toBe(0);
    expect(JSON.parse(r1.stdout).response).toBe("Prior successful answer");

    // Turn 2: --continue fails with empty finish_reason=length
    const r2 = await runCliAsync(["ask", ...commonFlags, "--continue", "--json", "Second"]);
    expect(r2.status).toBe(1);
    const p2 = JSON.parse(r2.stdout) as { response: string; truncated: boolean; error: string | null };
    expect(p2.response).toBe("");
    expect(p2.truncated).toBe(true);
    expect(p2.error).toBeTruthy();

    // Turn 3: partial truncated response in text mode
    const r3 = await runCliAsync(["ask", ...commonFlags, "Third"]);
    expect(r3.status).toBe(0);
    expect(r3.stdout).toContain("Partial answer cut off");
    expect(r3.stderr).toContain("truncated");

    // Turn 4: empty truncated response in text mode with --show-thinking flushes newline before Error:
    const r4 = await runCliAsync(["ask", ...commonFlags, "--show-thinking", "Fourth"]);
    expect(r4.status).toBe(1);
    expect(r4.stdout.trim()).toBe("");
    expect(r4.stderr).toContain("still thinking\nError:");
  });

  it("loads workspace .helm/settings.json via --workspace in doctor and ask, and reports cloudbase/custom in doctor", async () => {
    const mock = await startMockOpenAIServer([
      {
        text: ["Workspace settings applied"],
        finishReason: "stop",
        usage: { prompt_tokens: 50, completion_tokens: 20 },
      },
    ]);
    servers.push(mock);

    const ws = mkDir("helm-ws-settings-");
    const otherCwd = mkDir("helm-other-cwd-");
    mkdirSync(join(ws, ".helm"), { recursive: true });
    writeFileSync(
      join(ws, ".helm", "settings.json"),
      JSON.stringify({
        provider: "custom",
        baseUrl: mock.url,
        model: "deepseek-chat",
        maxTokens: 3072,
        budgetMode: "context-window",
      }),
      "utf-8",
    );

    const docRes = spawnSync(
      "node",
      [bin, "doctor", "--json", `--workspace=${ws}`, `--sessions-dir=${join(ws, "sessions")}`],
      {
        cwd: otherCwd,
        encoding: "utf-8",
        timeout: 10000,
        env: {
          ...process.env,
          CLOUDBASE_API_KEY: "cb-key",
          CLOUDBASE_ENV_ID: "env-123",
          HELM_BASE_URL: "https://custom.example.test/v1",
        },
      },
    );
    expect(docRes.status).toBe(0);
    const report = JSON.parse(docRes.stdout) as {
      settings: { path: string | null };
      providers: {
        cloudbase: { configured: boolean; hasApiKey: boolean; hasBaseUrl: boolean };
        custom: { configured: boolean; hasBaseUrl: boolean };
      };
    };
    expect(report.settings.path).toBe(join(ws, ".helm", "settings.json"));
    expect(report.providers.cloudbase.configured).toBe(true);
    expect(report.providers.custom.configured).toBe(true);

    // Running ask from otherCwd with --workspace=<ws> loads <ws>/.helm/settings.json!
    const askRes = await runCliAsync(
      ["ask", `--workspace=${ws}`, `--sessions-dir=${join(ws, "sessions")}`, "--json", "Hi"],
      { cwd: otherCwd },
    );
    expect(askRes.status).toBe(0);
    expect(JSON.parse(askRes.stdout).response).toBe("Workspace settings applied");
    expect(mock.requests[0]?.max_tokens).toBe(3072);
  });

  it("supports REPL /config (redacting apiKey), /max-tokens live update, /thinking streaming, single usage:record, --no-budget tracking, and parallel tool cards", async () => {
    const mock = await startMockOpenAIServer([
      // Prompt 1: streaming thinking + final text + usage
      {
        reasoning: ["step-one ", "step-two"],
        text: ["Answer from hy4"],
        finishReason: "stop",
        usage: {
          prompt_tokens: 800,
          completion_tokens: 300,
          prompt_tokens_details: { cached_tokens: 150 },
          completion_tokens_details: { reasoning_tokens: 90 },
        },
      },
      // Prompt 2 inner turn 1: intermediate text + 2 parallel `read` calls with distinct toolCallIds
      {
        text: ["Reading both files..."],
        toolCalls: [
          { index: 0, id: "call_read_a", name: "read", arguments: JSON.stringify({ filePath: "a.txt" }) },
          { index: 1, id: "call_read_b", name: "read", arguments: JSON.stringify({ filePath: "b.txt" }) },
        ],
        finishReason: "tool_calls",
        usage: { prompt_tokens: 500, completion_tokens: 100 },
      },
      // Prompt 2 inner turn 2: truncated partial final answer
      {
        text: ["Read both files successfully"],
        finishReason: "length",
        usage: { prompt_tokens: 700, completion_tokens: 200 },
      },
    ]);
    servers.push(mock);

    const ws = mkDir("helm-repl-w2-");
    const sessionsDir = join(ws, "sessions");
    writeFileSync(join(ws, "a.txt"), "hello-a", "utf-8");
    writeFileSync(join(ws, "b.txt"), "line1-b\nline2-b", "utf-8");

    const input = [
      "/config",
      "/max-tokens",
      "/max-tokens 0",
      "/max-tokens 4096",
      "/thinking",
      "/thinking on",
      "First prompt",
      "/stats",
      "/usage",
      "/thinking off",
      "Read a.txt and b.txt",
      "/exit",
    ].join("\n") + "\n";

    const res = await runCliAsync(
      [
        "repl",
        "--provider=cloudbase",
        "--api-key=SUPER-SECRET-API-KEY-999",
        `--base-url=${mock.url}`,
        "--model=hy4-flash[1m]",
        "--max-tokens=2048",
        "--budget-mode=context-window",
        "--no-budget",
        "--non-interactive=auto-approve",
        `--workspace=${ws}`,
        `--sessions-dir=${sessionsDir}`,
        `--checkpoint-dir=${join(ws, "cp")}`,
      ],
      { input, timeoutMs: 20000 },
    );

    expect(res.status).toBe(0);
    // /config displays settings, [1m] auto tokenBudget=1000000, and NEVER leaks apiKey
    expect(res.stdout).toContain("Session Configuration");
    expect(res.stdout).toContain("cloudbase");
    expect(res.stdout).toContain("hy4-flash (raw: hy4-flash[1m])");
    expect(res.stdout).toContain("Max Tokens:     2048");
    expect(res.stdout).toContain("Token Budget:   1000000 (context-window)");
    expect(res.stdout).toContain("Thinking:       off");
    expect(res.stdout).not.toContain("SUPER-SECRET-API-KEY-999");

    // /max-tokens live update reflected in API request!
    expect(res.stdout).toContain("Max output tokens: 2048");
    expect(res.stdout).toContain("Usage: /max-tokens <positive-integer>");
    expect(res.stdout).toContain("Max output tokens set to: 4096");
    expect(mock.requests[0]?.max_tokens).toBe(4096);
    expect(mock.requests[0]?.model).toBe("hy4-flash");

    // /thinking on streamed reasoning text + thinking chars stats
    expect(res.stdout).toContain("Thinking preview: on");
    expect(res.stdout).toContain("step-one step-two");
    expect(res.stdout).toContain("Answer from hy4");
    expect(res.stdout).toContain("thinking chars");

    // /stats shows API tokens and /usage still tracks non-zero cost with --no-budget
    expect(res.stdout).toContain("800");
    expect(res.stdout).toContain("Text chars");

    // Parallel tool calls show BOTH distinct file args and formatToolSummary output without collision!
    expect(res.stdout).toContain("read(a.txt)");
    expect(res.stdout).toContain("a.txt (1 line)");
    expect(res.stdout).toContain("read(b.txt)");
    expect(res.stdout).toContain("b.txt (2 lines)");

    // Truncation warning surfaced on finish_reason=length
    expect(res.stdout).toContain("Output truncated");

    // Inspect REPL journal: single authoritative usage:record per provider turn (3 calls -> 3 records, NOT 6!)
    const journalMatch = res.stdout.match(/Journal → (.+\.jsonl)/);
    expect(journalMatch).toBeTruthy();
    const journalFile = journalMatch![1]!.trim();
    expect(existsSync(journalFile)).toBe(true);
    const journalLines = readFileSync(journalFile, "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const usageRecords = journalLines.filter((e) => e.type === "usage:record");
    expect(usageRecords).toHaveLength(3);
    expect(usageRecords[0]?.provider).toBe("cloudbase");
    expect(Number(usageRecords[0]?.costUsd)).toBeGreaterThan(0);

    // helm replay --stats shows cached= and reason=
    const statsRes = spawnSync("node", [bin, "replay", journalFile, "--stats"], {
      encoding: "utf-8",
      timeout: 10000,
    });
    expect(statsRes.status).toBe(0);
    expect(statsRes.stdout).toContain("cached=150");
    expect(statsRes.stdout).toContain("reason=90");
  });

  it("handles ambiguous /resume prefixes cleanly without crashing REPL", async () => {
    const ws = mkDir("helm-repl-ambig-");
    const sessionsDir = join(ws, "sessions");
    const store = new SessionStore(sessionsDir);
    for (const id of ["ambig-alpha", "ambig-beta"]) {
      store.save({
        id,
        title: id,
        workspaceRoot: ws,
        provider: "scripted",
        model: "scripted",
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T01:00:00.000Z",
        turnCount: 1,
        costUsd: 0,
        messages: [{ role: "user", content: id }],
      });
    }

    const res = await runCliAsync(
      [
        "repl",
        "--provider=scripted",
        `--workspace=${ws}`,
        `--sessions-dir=${sessionsDir}`,
        `--checkpoint-dir=${join(ws, "cp")}`,
      ],
      { input: "/resume ambig-\n/clear\n/exit\n" },
    );

    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Ambiguous session prefix");
    expect(res.stdout).toContain("Conversation history cleared");
  });
});
