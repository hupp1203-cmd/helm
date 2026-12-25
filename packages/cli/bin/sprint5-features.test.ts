import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn, spawnSync } from "node:child_process";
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

describe("Sprint 5 CLI end-to-end integration", () => {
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

  it("emits fallback notice and bills accurate fallback provider/model/cost when primary returns HTTP 500", async () => {
    // Primary (anthropic) returns HTTP 500
    const primaryMock = await startCustomHttpServer((_req, res) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { type: "api_error", message: "Primary overloaded" } }));
    });
    servers.push(primaryMock);

    // Fallback (gemini) returns HTTP 200 non-streaming OpenAI completion with usage
    const fallbackMock = await startCustomHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl_fb_1",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: "Fallback Gemini succeeded!" },
            },
          ],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 200,
            total_tokens: 1200,
          },
        }),
      );
    });
    servers.push(fallbackMock);

    const ws = mkDir("helm-s5-fallback-");
    const env = {
      ...process.env,
      GEMINI_API_KEY: "AIza-fallback-secret",
      GEMINI_BASE_URL: `${fallbackMock.baseUrl}/v1`,
    };

    const res = await runCliAsync(
      [
        "ask",
        "--provider=anthropic",
        "--api-key=sk-ant-primary",
        `--base-url=${primaryMock.baseUrl}`,
        "--model=claude-sonnet-4",
        "--fallback-provider=gemini",
        "--fallback-model=gemini-2.5-flash",
        "--no-stream",
        "--retries=0",
        `--workspace=${ws}`,
        `--sessions-dir=${join(ws, "sessions")}`,
        "--output-format=stream-json",
        "Say hello",
      ],
      { env },
    );

    expect(res.status).toBe(0);
    // Fallback warning notice printed to stderr
    expect(res.stderr).toContain("Provider fallback:");
    expect(res.stderr).toContain("anthropic/claude-sonnet-4");
    expect(res.stderr).toContain("gemini/gemini-2.5-flash");

    const events = res.stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    const usageEvent = events.find((e) => e.type === "usage:record");
    expect(usageEvent).toBeDefined();
    // usage:record reflects the fallback provider/model and gemini-2.5-flash pricing
    // (gemini-2.5-flash: $0.30/1M in, $2.50/1M out => 1000*0.30/1M + 200*2.50/1M = $0.0003 + $0.0005 = $0.0008)
    expect(usageEvent?.provider).toBe("gemini");
    expect(usageEvent?.model).toBe("gemini-2.5-flash");
    expect(Number(usageEvent?.costUsd)).toBeCloseTo(0.0008, 6);

    const askResult = events.find((e) => e.type === "ask:result") as {
      provider: string;
      model: string;
      response: string;
      usage: { costUsd: number };
    };
    expect(askResult).toBeDefined();
    expect(askResult.provider).toBe("gemini");
    expect(askResult.model).toBe("gemini-2.5-flash");
    expect(askResult.response).toBe("Fallback Gemini succeeded!");
    expect(askResult.usage.costUsd).toBeCloseTo(0.0008, 6);
  });

  it("reports gemini in helm doctor --json and probes gemini via helm doctor --probe --provider=gemini", async () => {
    const secret = "AIza-gemini-doctor-probe-secret";
    const mock = await startCustomHttpServer((req, res) => {
      if (req.headers.authorization === `Bearer ${secret}`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "cmpl_g", choices: [] }));
      } else {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid key" } }));
      }
    });
    servers.push(mock);

    const ws = mkDir("helm-s5-gemini-doc-");
    const env = {
      ...process.env,
      GEMINI_API_KEY: secret,
    };

    const docRes = await runCliAsync(
      [
        "doctor",
        "--probe",
        "--provider=gemini",
        "--model=gemini-2.5-pro[1m]",
        `--base-url=${mock.baseUrl}/v1beta/openai`,
        "--json",
        `--workspace=${ws}`,
        `--sessions-dir=${join(ws, "s")}`,
      ],
      { env },
    );

    expect(docRes.status).toBe(0);
    expect(docRes.stdout).not.toContain(secret);
    const parsed = JSON.parse(docRes.stdout) as {
      providers: { gemini: { env: string; configured: boolean } };
      probe: { ok: boolean; provider: string; protocol: string; model: string; requestedModel: string };
    };
    expect(parsed.providers.gemini).toEqual({
      env: "GEMINI_API_KEY | GOOGLE_API_KEY",
      configured: true,
    });
    expect(parsed.probe).toMatchObject({
      ok: true,
      provider: "gemini",
      protocol: "openai",
      model: "gemini-2.5-pro",
      requestedModel: "gemini-2.5-pro[1m]",
    });
    expect(mock.requests[0]?.url).toBe("/v1beta/openai/chat/completions");
  });

  it("supports helm replay --filter-tool, --errors-only, and --run-id timeline filters", () => {
    const ws = mkDir("helm-s5-replay-filter-");
    const jPath = join(ws, "timeline.jsonl");
    const t0 = Date.now();
    writeFileSync(
      jPath,
      [
        JSON.stringify({ type: "run:start", runId: "r-root", timestamp: t0 }),
        JSON.stringify({ type: "tool:call", runId: "r-root", turnIndex: 0, toolName: "read", args: { filePath: "a.ts" }, timestamp: t0 + 10 }),
        JSON.stringify({ type: "tool:result", runId: "r-root", turnIndex: 0, toolName: "read", output: "ok", timestamp: t0 + 20 }),
        JSON.stringify({ type: "tool:call", runId: "r-root", turnIndex: 1, toolName: "bash", args: { command: "false" }, timestamp: t0 + 30 }),
        JSON.stringify({ type: "tool:result", runId: "r-root", turnIndex: 1, toolName: "bash", output: "Error: command failed", timestamp: t0 + 60 }),
        JSON.stringify({ type: "subagent:spawn", runId: "r-root", childRunId: "r-root-s1", task: "Check child", timestamp: t0 + 70 }),
        JSON.stringify({ type: "tool:call", runId: "r-root-s1", turnIndex: 0, toolName: "grep", args: { pattern: "foo" }, timestamp: t0 + 80 }),
        JSON.stringify({ type: "tool:result", runId: "r-root-s1", turnIndex: 0, toolName: "grep", output: "matches: 1", timestamp: t0 + 95 }),
        JSON.stringify({ type: "subagent:complete", runId: "r-root-s1", parentRunId: "r-root", exitCode: 0, summary: "done", turns: 1, durationMs: 25, timestamp: t0 + 100 }),
        JSON.stringify({ type: "run:end", runId: "r-root", exitCode: 0, timestamp: t0 + 120 }),
      ].join("\n") + "\n",
    );

    // 1. --filter-tool=bash
    const byTool = spawnSync("node", [bin, "replay", jPath, "--filter-tool=bash"], {
      encoding: "utf-8",
      timeout: 10000,
    });
    expect(byTool.status).toBe(0);
    expect(byTool.stdout).toContain("bash");
    expect(byTool.stdout).not.toContain("tool:call read");
    expect(byTool.stdout).not.toContain("tool:call grep");

    // 2. --errors-only
    const errOnly = spawnSync("node", [bin, "replay", jPath, "--errors-only"], {
      encoding: "utf-8",
      timeout: 10000,
    });
    expect(errOnly.status).toBe(0);
    expect(errOnly.stdout).toContain("bash");
    expect(errOnly.stdout).toContain("Error: command failed");
    expect(errOnly.stdout).not.toContain("tool:call read");

    // 3. --timeline --run-id=r-root-s1 preserves subagent:spawn frame + child grep
    const byChildRun = spawnSync("node", [bin, "replay", jPath, "--timeline", "--run-id=r-root-s1"], {
      encoding: "utf-8",
      timeout: 10000,
    });
    expect(byChildRun.status).toBe(0);
    expect(byChildRun.stdout).toContain("r-root-s1");
    expect(byChildRun.stdout).toContain("grep");
    expect(byChildRun.stdout).not.toContain("tool:call read");
  });
});
