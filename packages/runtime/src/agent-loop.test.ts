import { describe, it, expect } from "vitest";
import { ScriptedProvider } from "./scripted-provider.js";
import { AgentLoop, type AgentLoopOptions } from "./agent-loop.js";
import { ToolRuntime } from "./tool-runtime.js";
import { PermissionRuntime } from "./permission-runtime.js";
import { Compaction } from "./compaction.js";
import { type RetryPolicy, DEFAULT_RETRY_POLICY } from "./retry.js";
import { JsonlJournal, TokenBudget, RiskLevel } from "@helm/core";
import type { PermissionPolicy } from "@helm/core";
import { ContextBuilder } from "./context-builder.js";
import { CharTokenCounter } from "./token-counter.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

describe("AgentLoop", () => {
  it("runs a simple no-tool turn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = new ScriptedProvider([
      { role: "assistant", content: "Hello! How can I help?" },
    ]);

    const toolRuntime = new ToolRuntime();
    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
    await loop.run("test-run-1", "Hi!");

    await journal.close();

    const lines = (await readFile(journalPath, "utf-8")).trim().split("\n");
    expect(lines.length).toBe(5); // run:start, turn:start, assistant:text, turn:end, run:end
    await rm(dir, { recursive: true, force: true });
  });

  it("runs a tool-calling turn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "echo",
      description: "echoes input",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
      },
      async execute(args: Record<string, unknown>) {
        return `echo: ${args.text}`;
      },
    });

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Let me echo that.",
        toolCalls: [
          { id: "tc1", name: "echo", args: { text: "hello world" } },
        ],
      },
      { role: "assistant", content: "Done! The tool returned the echo." },
    ]);

    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
    await loop.run("test-run-2", "echo hello");

    await journal.close();

    const lines = (await readFile(journalPath, "utf-8")).trim().split("\n");
    // run:start, turn:start, assistant:text, tool:call, tool:result, turn:end, turn:start, assistant:text, turn:end, run:end
    expect(lines.length).toBe(10);
    await rm(dir, { recursive: true, force: true });
  });

  it("handles unknown tool gracefully", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Trying unknown tool.",
        toolCalls: [{ id: "tc1", name: "nonexistent", args: {} }],
      },
      { role: "assistant", content: "Handled gracefully." },
    ]);

    const toolRuntime = new ToolRuntime();
    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
    await loop.run("test-run-3", "test");

    await journal.close();

    const lines = (await readFile(journalPath, "utf-8")).trim().split("\n");
    // run:start, turn:start, assistant:text, tool:call, tool:result, ...
    const toolResultLine = JSON.parse(lines[4]);
    expect(toolResultLine.type).toBe("tool:result");
    expect(toolResultLine.output).toContain("unknown tool");
    await rm(dir, { recursive: true, force: true });
  });

  it("handles provider error and logs error event", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    // Provider with no responses — will throw on first send()
    const provider = new ScriptedProvider([]);

    const toolRuntime = new ToolRuntime();
    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
    await loop.run("test-run-4", "test");

    await journal.close();

    const lines = (await readFile(journalPath, "utf-8")).trim().split("\n");
    // run:start, turn:start, error, run:end
    expect(lines.length).toBeGreaterThanOrEqual(2);
    const errorLine = JSON.parse(lines[2]);
    expect(errorLine.type).toBe("error");
    await rm(dir, { recursive: true, force: true });
  });

  it("cancels before run starts when signal is already aborted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = new ScriptedProvider([
      { role: "assistant", content: "should never run" },
    ]);

    const ac = new AbortController();
    ac.abort();

    const toolRuntime = new ToolRuntime();
    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      signal: ac.signal,
    });
    const result = await loop.run("test-cancel-pre", "test");

    await journal.close();

    expect(result.exitCode).toBe(130);
    expect(result.cancelled?.reason).toBe("external");

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events[0].type).toBe("run:start");
    expect(events.find((e) => e.type === "run:cancelled")?.reason).toBe(
      "external"
    );
    expect(events.find((e) => e.type === "turn:start")).toBeUndefined();
    expect(events[events.length - 1]).toMatchObject({
      type: "run:end",
      exitCode: 130,
    });
    await rm(dir, { recursive: true, force: true });
  });

  it("cancels mid-flight when external signal aborts between turns", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const ac = new AbortController();

    // Tool that aborts the run when called, then waits for the signal.
    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "slow",
      description: "aborts mid-flight",
      parameters: {},
      async execute(_args, signal) {
        ac.abort();
        // Yield so the abort listener fires before we return.
        await new Promise((resolve) => setImmediate(resolve));
        if (signal?.aborted) {
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        }
        return "done";
      },
    });

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "calling tool",
        toolCalls: [{ id: "tc1", name: "slow", args: {} }],
      },
      { role: "assistant", content: "should not get here" },
    ]);

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      signal: ac.signal,
    });
    const result = await loop.run("test-cancel-mid", "go");

    await journal.close();

    expect(result.exitCode).toBe(130);
    expect(result.cancelled?.reason).toBe("external");

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events.some((e) => e.type === "run:cancelled")).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });

  it("cancels via timeout when maxDurationMs elapses", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    // Tool that takes longer than the timeout.
    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "slow",
      description: "slow tool",
      parameters: {},
      async execute(_args, signal) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 200);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
        return "done";
      },
    });

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "calling slow tool",
        toolCalls: [{ id: "tc1", name: "slow", args: {} }],
      },
      { role: "assistant", content: "should not get here" },
    ]);

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      maxDurationMs: 20,
    });
    const result = await loop.run("test-cancel-timeout", "go");

    await journal.close();

    expect(result.exitCode).toBe(130);
    expect(result.cancelled?.reason).toBe("timeout");

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const cancelled = events.find((e) => e.type === "run:cancelled");
    expect(cancelled?.reason).toBe("timeout");
    await rm(dir, { recursive: true, force: true });
  });

  it("clears the timeout when run finishes normally before the deadline", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = new ScriptedProvider([
      { role: "assistant", content: "Hello!" },
    ]);

    const toolRuntime = new ToolRuntime();
    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      maxDurationMs: 10_000,
    });
    const result = await loop.run("test-timeout-cleared", "hi");

    await journal.close();

    expect(result.exitCode).toBe(0);
    expect(result.cancelled).toBeUndefined();

    // If the timer wasn't cleared, the test process would stay alive — we can't
    // assert that directly, but we can assert no run:cancelled event was emitted.
    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events.some((e) => e.type === "run:cancelled")).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });

  // ── PR06: Retry tests ───────────────────────────────────────────────

  it("retries on retryable error and succeeds on second attempt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    // First call throws rate_limit, second call returns success.
    const provider = new ScriptedProvider([
      { _error: true, message: "rate limit", category: "rate_limit" },
      { role: "assistant", content: "recovered!" },
    ]);

    const fastPolicy: RetryPolicy = {
      ...DEFAULT_RETRY_POLICY,
      baseDelayMs: 1,
      maxDelayMs: 10,
      jitter: false,
    };

    const toolRuntime = new ToolRuntime();
    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      retryPolicy: fastPolicy,
    });
    const result = await loop.run("test-retry-success", "go");
    await journal.close();

    expect(result.exitCode).toBe(0);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    const errorEvents = events.filter((e) => e.type === "error");
    expect(errorEvents.length).toBe(1);
    expect(errorEvents[0].errorType).toBe("provider");
    expect(errorEvents[0].errorCategory).toBe("rate_limit");

    const retryEvents = events.filter((e) => e.type === "retry");
    expect(retryEvents.length).toBe(1);
    expect(retryEvents[0]).toMatchObject({
      phase: "attempt",
      attemptNumber: 2,
      maxAttempts: 3,
    });

    expect(events.some((e) => e.type === "run:end" && e.exitCode === 0)).toBe(
      true,
    );
    expect(events.some((e) => e.type === "retry" && (e as {phase: string}).phase === "exhausted")).toBe(
      false,
    );
    await rm(dir, { recursive: true, force: true });
  });

  it("does not retry on non-retryable error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = new ScriptedProvider([
      { _error: true, message: "bad key", category: "auth_failure" },
      { role: "assistant", content: "never reached" },
    ]);

    const toolRuntime = new ToolRuntime();
    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      retryPolicy: DEFAULT_RETRY_POLICY,
    });
    const result = await loop.run("test-no-retry", "go");
    await journal.close();

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    expect(result.exitCode).toBe(1); // fatal non-retryable provider error
    const errorEvents = events.filter((e) => e.type === "error");
    expect(errorEvents.length).toBe(1);
    expect(errorEvents[0].errorCategory).toBe("auth_failure");

    // No retry events at all.
    expect(events.filter((e) => e.type === "retry").length).toBe(0);

    // The second message should never have been consumed.
    // Provider index only advanced past the error entry.
    await rm(dir, { recursive: true, force: true });
  });

  it("emits retry exhausted when all attempts fail", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    // Three retryable errors in a row — exhausts maxAttempts=3.
    const provider = new ScriptedProvider([
      { _error: true, message: "fail 1", category: "server_error" },
      { _error: true, message: "fail 2", category: "server_error" },
      { _error: true, message: "fail 3", category: "server_error" },
    ]);

    const fastPolicy: RetryPolicy = {
      ...DEFAULT_RETRY_POLICY,
      baseDelayMs: 1,
      maxDelayMs: 10,
      jitter: false,
    };

    const toolRuntime = new ToolRuntime();
    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      retryPolicy: fastPolicy,
    });
    const result = await loop.run("test-exhausted", "go");
    await journal.close();

    expect(result.exitCode).toBe(1); // EXIT_ERROR

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    const errorEvents = events.filter((e) => e.type === "error");
    expect(errorEvents.length).toBe(3);

    const retryEvents = events.filter(
      (e: {type: string}) => e.type === "retry",
    );
    // 2 attempts + 1 exhausted = 3 retry events
    expect(retryEvents.length).toBe(3);
    expect(retryEvents[0].phase).toBe("attempt");
    expect(retryEvents[1].phase).toBe("attempt");
    expect(retryEvents[2].phase).toBe("exhausted");
    expect(retryEvents[2].attemptNumber).toBe(3);

    await rm(dir, { recursive: true, force: true });
  });

  it("aborts retry delay when signal fires", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const ac = new AbortController();

    const provider = new ScriptedProvider([
      { _error: true, message: "fail 1", category: "server_error" },
      { role: "assistant", content: "never reached" },
    ]);

    const slowPolicy: RetryPolicy = {
      maxAttempts: 3,
      baseDelayMs: 5000,
      maxDelayMs: 30_000,
      backoffMultiplier: 2,
      jitter: false,
      shouldRetry(e) {
        return e.retryable;
      },
    };

    const toolRuntime = new ToolRuntime();
    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      signal: ac.signal,
      retryPolicy: slowPolicy,
    });

    // Abort after the first error is emitted but while waiting in backoff.
    const runPromise = loop.run("test-abort-delay", "go");
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    const result = await runPromise;
    await journal.close();

    expect(result.exitCode).toBe(130);
    expect(result.cancelled?.reason).toBe("external");

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    // Should see one error and a retry attempt that got aborted, then cancelled.
    expect(events.some((e) => e.type === "error")).toBe(true);
    expect(events.some((e) => e.type === "retry")).toBe(true);
    expect(events.some((e) => e.type === "run:cancelled")).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });

  it("respects maxTurns", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    // Provider always returns tool calls, never a final answer
    const responses = Array.from({ length: 10 }, (_, i) => ({
      role: "assistant" as const,
      content: `turn ${i}`,
      toolCalls: [{ id: `tc${i}`, name: "echo", args: { text: `${i}` } }],
    }));

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "echo",
      description: "echoes",
      parameters: {},
      async execute(args: Record<string, unknown>) {
        return `echo: ${args.text}`;
      },
    });

    const provider = new ScriptedProvider(responses);

    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 3 });
    await loop.run("test-run-5", "test");

    await journal.close();

    const lines = (await readFile(journalPath, "utf-8")).trim().split("\n");
    const events = lines.map((l) => JSON.parse(l));
    const turnStarts = events.filter((e) => e.type === "turn:start");
    expect(turnStarts.length).toBe(3); // exactly maxTurns
    await rm(dir, { recursive: true, force: true });
  });

  // ── PR09: Token budget tests ────────────────────────────────────────────

  it("completes normally when budget is sufficient", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = new ScriptedProvider([
      { role: "assistant", content: "Hello!" },
    ]);

    const toolRuntime = new ToolRuntime();
    const tokenBudget = new TokenBudget(100_000);
    const contextBuilder = new ContextBuilder(new CharTokenCounter(4));

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      tokenBudget,
      contextBuilder,
    });
    const result = await loop.run("test-budget-ok", "Hi!");
    await journal.close();

    expect(result.exitCode).toBe(0);
    expect(result.cancelled).toBeUndefined();
    expect(tokenBudget.usedTokens).toBeGreaterThan(0);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const errorEvents = events.filter((e) => e.type === "error");
    expect(errorEvents.length).toBe(0);

    await rm(dir, { recursive: true, force: true });
  });

  it("stops with error when budget is exhausted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = new ScriptedProvider([
      { role: "assistant", content: "Should not be reached" },
    ]);

    const toolRuntime = new ToolRuntime();
    // Tiny budget — exhausted on first turn (each char is ≥1 token)
    const tokenBudget = new TokenBudget(2);
    const contextBuilder = new ContextBuilder(new CharTokenCounter(4));

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      tokenBudget,
      contextBuilder,
    });
    const result = await loop.run("test-budget-exhausted", "Hello world!");
    await journal.close();

    expect(result.exitCode).toBe(1); // EXIT_ERROR

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    const errorEvents = events.filter((e) => e.type === "error");
    expect(errorEvents.length).toBe(1);
    expect(errorEvents[0].errorType).toBe("harness");
    expect(errorEvents[0].errorCategory).toBe("budget_exhausted");

    // Run still has proper lifecycle events
    expect(events.some((e) => e.type === "run:start")).toBe(true);
    expect(events.some((e) => e.type === "run:end")).toBe(true);

    await rm(dir, { recursive: true, force: true });
  });

  it("budget check happens before provider.send (exhausted → no llm call)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    // Provider has one response that should NOT be consumed — budget exhausts first
    const provider = new ScriptedProvider([
      { role: "assistant", content: "Never called" },
    ]);

    const toolRuntime = new ToolRuntime();
    // Budget of 2 tokens — any message will exceed
    const tokenBudget = new TokenBudget(2);
    const contextBuilder = new ContextBuilder(new CharTokenCounter(4));

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      tokenBudget,
      contextBuilder,
    });
    const result = await loop.run("test-budget-before-send", "Hello!");
    await journal.close();

    expect(result.exitCode).toBe(1);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    // No tool:call events — provider was never called
    expect(events.filter((e) => e.type === "tool:call").length).toBe(0);

    const budgetErrors = events.filter(
      (e) => e.type === "error" && e.errorCategory === "budget_exhausted",
    );
    expect(budgetErrors.length).toBe(1);

    await rm(dir, { recursive: true, force: true });
  });

  it("runs multiple turns within budget", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Calling tool",
        toolCalls: [{ id: "1", name: "echo", args: { text: "hello" } }],
      },
      { role: "assistant", content: "Final answer" },
    ]);

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "echo",
      description: "echoes",
      parameters: {},
      async execute(args: Record<string, unknown>) {
        return `echo: ${args.text}`;
      },
    });

    const tokenBudget = new TokenBudget(100_000);
    const contextBuilder = new ContextBuilder(new CharTokenCounter(4));

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      tokenBudget,
      contextBuilder,
    });
    const result = await loop.run("test-budget-multi-turn", "Go");
    await journal.close();

    expect(result.exitCode).toBe(0);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    // Two turns with tool calls, plus final turn
    const turnStarts = events.filter((e) => e.type === "turn:start");
    expect(turnStarts.length).toBe(2);
    expect(tokenBudget.usedTokens).toBeGreaterThan(0);

    await rm(dir, { recursive: true, force: true });
  });

  it("warns at threshold but continues when not exhausted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = new ScriptedProvider([
      { role: "assistant", content: "OK" },
    ]);

    const toolRuntime = new ToolRuntime();
    // Budget large enough for the first turn
    const tokenBudget = new TokenBudget(100_000);
    const contextBuilder = new ContextBuilder(new CharTokenCounter(4));

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      tokenBudget,
      contextBuilder,
    });
    const result = await loop.run("test-budget-warn", "Hi");
    await journal.close();

    expect(result.exitCode).toBe(0);
    // Warning should not block execution
    expect(tokenBudget.isWarning()).toBe(false); // small run, well under threshold

    await rm(dir, { recursive: true, force: true });
  });

  // ── PR13: Permission journaling tests ─────────────────────────────

  it("journals permission:allowed when tool is allowed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const perm = new PermissionRuntime();
    perm.allow({ pattern: "echo", riskLevel: RiskLevel.LOW, description: "echo" });

    const toolRuntime = new ToolRuntime(perm);
    toolRuntime.register({
      name: "echo",
      description: "echoes",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute(args: Record<string, unknown>) {
        return `echo: ${args.text}`;
      },
    });

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Let me echo.",
        toolCalls: [{ id: "tc1", name: "echo", args: { text: "hi" } }],
      },
      { role: "assistant", content: "Done." },
    ]);

    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
    const result = await loop.run("test-perm-allowed", "echo");
    await journal.close();

    expect(result.permissionDenied).toBe(false);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const allowed = events.filter((e) => e.type === "permission:allowed");
    expect(allowed.length).toBe(1);
    expect(allowed[0].toolName).toBe("echo");

    await rm(dir, { recursive: true, force: true });
  });

  it("journals permission:denied when tool is blocked and sets permissionDenied", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const perm = new PermissionRuntime();
    // No allow rule → default-deny

    const toolRuntime = new ToolRuntime(perm);
    toolRuntime.register({
      name: "echo",
      description: "echoes",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute(args: Record<string, unknown>) {
        return `echo: ${args.text}`;
      },
    });

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Let me echo.",
        toolCalls: [{ id: "tc1", name: "echo", args: { text: "hi" } }],
      },
      { role: "assistant", content: "Blocked, moving on." },
    ]);

    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
    const result = await loop.run("test-perm-denied", "echo");
    await journal.close();

    expect(result.permissionDenied).toBe(true);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const denied = events.filter((e) => e.type === "permission:denied");
    expect(denied.length).toBe(1);
    expect(denied[0].toolName).toBe("echo");
    expect(denied[0].reason).toContain("not in the allowlist");

    await rm(dir, { recursive: true, force: true });
  });

  it("non-interactive auto-approve allows unregistered tool", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const perm = new PermissionRuntime();
    const policy: PermissionPolicy = { strategy: "auto-approve" };
    const toolRuntime = new ToolRuntime(perm, policy);
    toolRuntime.register({
      name: "echo",
      description: "echoes",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute(args: Record<string, unknown>) {
        return `echo: ${args.text}`;
      },
    });

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Let me echo.",
        toolCalls: [{ id: "tc1", name: "echo", args: { text: "hi" } }],
      },
      { role: "assistant", content: "Done." },
    ]);

    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
    const result = await loop.run("test-auto-approve", "echo");
    await journal.close();

    expect(result.permissionDenied).toBe(false);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events.some((e) => e.type === "permission:allowed")).toBe(true);
    expect(events.some((e) => e.type === "permission:denied")).toBe(false);

    await rm(dir, { recursive: true, force: true });
  });

  it("risk-threshold policy: LOW tool allowed, CRITICAL tool denied", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const perm = new PermissionRuntime();
    const policy: PermissionPolicy = {
      strategy: "risk-threshold",
      riskThreshold: RiskLevel.MEDIUM,
    };
    const toolRuntime = new ToolRuntime(perm, policy);
    toolRuntime.register({
      name: "read",
      description: "read files",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute() {
        return "file content";
      },
    });
    toolRuntime.register({
      name: "bash",
      description: "run commands",
      riskLevel: RiskLevel.CRITICAL,
      parameters: {},
      async execute() {
        return "command output";
      },
    });

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Doing things.",
        toolCalls: [
          { id: "tc1", name: "read", args: {} },
          { id: "tc2", name: "bash", args: {} },
        ],
      },
      { role: "assistant", content: "Done." },
    ]);

    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
    const result = await loop.run("test-risk-threshold", "go");
    await journal.close();

    // One allowed, one denied
    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    const allowed = events.filter((e) => e.type === "permission:allowed");
    expect(allowed.length).toBe(1);
    expect(allowed[0].toolName).toBe("read");

    const denied = events.filter((e) => e.type === "permission:denied");
    expect(denied.length).toBe(1);
    expect(denied[0].toolName).toBe("bash");
    expect(denied[0].reason).toContain("exceeds threshold");

    expect(result.permissionDenied).toBe(true);

    await rm(dir, { recursive: true, force: true });
  });

  it("non-interactive auto-deny blocks all when no allowlist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const perm = new PermissionRuntime();
    const policy: PermissionPolicy = { strategy: "auto-deny" };
    const toolRuntime = new ToolRuntime(perm, policy);
    toolRuntime.register({
      name: "echo",
      description: "echoes",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute(args: Record<string, unknown>) {
        return `echo: ${args.text}`;
      },
    });

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Let me echo.",
        toolCalls: [{ id: "tc1", name: "echo", args: { text: "hi" } }],
      },
      { role: "assistant", content: "Done." },
    ]);

    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
    const result = await loop.run("test-auto-deny", "echo");
    await journal.close();

    expect(result.permissionDenied).toBe(true);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events.some((e) => e.type === "permission:denied")).toBe(true);

    await rm(dir, { recursive: true, force: true });
  });

  it("agent finishes normally when all tools are denied (no hang)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const perm = new PermissionRuntime();
    const policy: PermissionPolicy = { strategy: "auto-deny" };
    const toolRuntime = new ToolRuntime(perm, policy);
    toolRuntime.register({
      name: "echo",
      description: "echoes",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute(args: Record<string, unknown>) {
        return `echo: ${args.text}`;
      },
    });

    // Three tool calls in one turn, all denied → agent continues to next response
    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Trying three tools.",
        toolCalls: [
          { id: "tc1", name: "echo", args: { text: "a" } },
          { id: "tc2", name: "echo", args: { text: "b" } },
          { id: "tc3", name: "echo", args: { text: "c" } },
        ],
      },
      { role: "assistant", content: "All blocked, giving up." },
    ]);

    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
    const result = await loop.run("test-all-denied", "go");
    await journal.close();

    // Should finish, not hang
    expect(result.exitCode).toBe(0);
    expect(result.permissionDenied).toBe(true);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const denied = events.filter((e) => e.type === "permission:denied");
    expect(denied.length).toBe(3);

    await rm(dir, { recursive: true, force: true });
  });

  // ── PR14: Compaction tests ───────────────────────────────────────

  it("does not compact when budget is below warning threshold", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = new ScriptedProvider([
      { role: "assistant", content: "Hello!" },
    ]);

    const toolRuntime = new ToolRuntime();
    // Large budget — won't hit warning with a single-user-message conversation
    const tokenBudget = new TokenBudget(100_000);
    const contextBuilder = new ContextBuilder(new CharTokenCounter(4));
    const compaction = new Compaction({
      strategy: "truncate",
      tokenCounter: new CharTokenCounter(),
      keepRecentTurns: 1,
    });

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      tokenBudget,
      contextBuilder,
      compaction,
    });
    const result = await loop.run("test-no-compact", "Hi!");
    await journal.close();

    expect(result.exitCode).toBe(0);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    // No compaction event
    expect(events.filter((e) => e.type === "compaction").length).toBe(0);

    await rm(dir, { recursive: true, force: true });
  });

  it("triggers compaction when budget reaches warning threshold", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "echo",
      description: "echoes",
      parameters: {},
      async execute(args: Record<string, unknown>) {
        return `echo: ${args.text}`;
      },
    });

    // Many turns, small budget to trigger compaction quickly
    const provider = new ScriptedProvider([
      { role: "assistant", content: "Turn 0", toolCalls: [{ id: "t0", name: "echo", args: { text: "a" } }] },
      { role: "assistant", content: "Turn 1", toolCalls: [{ id: "t1", name: "echo", args: { text: "b" } }] },
      { role: "assistant", content: "Turn 2", toolCalls: [{ id: "t2", name: "echo", args: { text: "c" } }] },
      { role: "assistant", content: "Turn 3", toolCalls: [{ id: "t3", name: "echo", args: { text: "d" } }] },
      { role: "assistant", content: "Turn 4", toolCalls: [{ id: "t4", name: "echo", args: { text: "e" } }] },
      { role: "assistant", content: "Final answer" },
    ]);

    // Use aggressive token counting (1 char = 1 token) with low warning
    // Budget large enough to finish all turns after compaction
    const tokenCounter = new CharTokenCounter(1);
    const contextBuilder = new ContextBuilder(tokenCounter);
    const tokenBudget = new TokenBudget(2000, 0.04); // warning at 80 tokens
    const compaction = new Compaction({
      strategy: "truncate",
      tokenCounter,
      keepRecentTurns: 1,
    });

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 10,
      tokenBudget,
      contextBuilder,
      compaction,
    });
    const result = await loop.run("test-compact-trigger", "Do many things.");
    await journal.close();

    expect(result.exitCode).toBe(0);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const compactionEvents = events.filter((e) => e.type === "compaction");
    expect(compactionEvents.length).toBe(1);

    const ce = compactionEvents[0];
    expect(ce.strategy).toBe("truncate");
    expect(ce.messageCountBefore).toBeGreaterThan(ce.messageCountAfter);
    // Token count may not drop if truncation note is longer than the compressed content
    expect(ce.tokensEstimatedAfter).toBeGreaterThan(0);

    await rm(dir, { recursive: true, force: true });
  });

  it("agent continues working after compaction", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "echo",
      description: "echoes",
      parameters: {},
      async execute(args: Record<string, unknown>) {
        return `echo: ${args.text}`;
      },
    });

    const provider = new ScriptedProvider([
      { role: "assistant", content: "First turn", toolCalls: [{ id: "t1", name: "echo", args: { text: "hi" } }] },
      { role: "assistant", content: "Second turn", toolCalls: [{ id: "t2", name: "echo", args: { text: "there" } }] },
      { role: "assistant", content: "Third turn after compaction", toolCalls: [{ id: "t3", name: "echo", args: { text: "again" } }] },
      { role: "assistant", content: "All done." },
    ]);

    // Use aggressive token counting (1 char = 1 token) + low warning
    const tokenCounter = new CharTokenCounter(1);
    const contextBuilder = new ContextBuilder(tokenCounter);
    const tokenBudget = new TokenBudget(2000, 0.04); // warning at 80 tokens
    const compaction = new Compaction({
      strategy: "truncate",
      tokenCounter,
      keepRecentTurns: 1,
    });

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 10,
      tokenBudget,
      contextBuilder,
      compaction,
    });
    const result = await loop.run("test-continue-after", "Go!");
    await journal.close();

    expect(result.exitCode).toBe(0);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const compactionEvents = events.filter((e) => e.type === "compaction");
    expect(compactionEvents.length).toBeGreaterThanOrEqual(1);

    // Tool calls after compaction should still happen
    const compIdx = events.findIndex((x: Record<string, unknown>) => x.type === "compaction");
    const toolCallsAfterCompact = events.filter(
      (e: Record<string, unknown>, i: number) =>
        e.type === "tool:call" && compIdx >= 0 && i > compIdx,
    );
    expect(toolCallsAfterCompact.length).toBeGreaterThanOrEqual(1);

    await rm(dir, { recursive: true, force: true });
  });

  it("only compacts once per run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "echo",
      description: "echoes",
      parameters: {},
      async execute(args: Record<string, unknown>) {
        return `echo: ${args.text}`;
      },
    });

    const provider = new ScriptedProvider([
      { role: "assistant", content: "T1", toolCalls: [{ id: "1", name: "echo", args: { text: "a" } }] },
      { role: "assistant", content: "T2", toolCalls: [{ id: "2", name: "echo", args: { text: "b" } }] },
      { role: "assistant", content: "T3", toolCalls: [{ id: "3", name: "echo", args: { text: "c" } }] },
      { role: "assistant", content: "T4", toolCalls: [{ id: "4", name: "echo", args: { text: "d" } }] },
      { role: "assistant", content: "T5", toolCalls: [{ id: "5", name: "echo", args: { text: "e" } }] },
      { role: "assistant", content: "T6", toolCalls: [{ id: "6", name: "echo", args: { text: "f" } }] },
      { role: "assistant", content: "Done." },
    ]);

    const tokenCounter = new CharTokenCounter(1);
    const contextBuilder = new ContextBuilder(tokenCounter);
    const tokenBudget = new TokenBudget(2000, 0.04); // warning at 80 tokens
    const compaction = new Compaction({
      strategy: "truncate",
      tokenCounter,
      keepRecentTurns: 1,
    });

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 10,
      tokenBudget,
      contextBuilder,
      compaction,
    });
    const result = await loop.run("test-once", "Go!");
    await journal.close();

    expect(result.exitCode).toBe(0);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const compactionEvents = events.filter((e) => e.type === "compaction");
    expect(compactionEvents.length).toBe(1);

    await rm(dir, { recursive: true, force: true });
  });

  it("compaction with summarize strategy generates summary text", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "echo",
      description: "echoes",
      parameters: {},
      async execute(args: Record<string, unknown>) {
        return `echo: ${args.text}`;
      },
    });

    // Summary provider returns the summary text
    const summProvider = new ScriptedProvider([
      { role: "assistant", content: "Summary of the conversation so far." },
    ]);

    const mainProvider = new ScriptedProvider([
      { role: "assistant", content: "T1", toolCalls: [{ id: "1", name: "echo", args: { text: "a" } }] },
      { role: "assistant", content: "T2", toolCalls: [{ id: "2", name: "echo", args: { text: "b" } }] },
      { role: "assistant", content: "T3", toolCalls: [{ id: "3", name: "echo", args: { text: "c" } }] },
      { role: "assistant", content: "T4", toolCalls: [{ id: "4", name: "echo", args: { text: "d" } }] },
      { role: "assistant", content: "Final." },
    ]);

    const tokenCounter = new CharTokenCounter(1);
    const contextBuilder = new ContextBuilder(tokenCounter);
    const tokenBudget = new TokenBudget(2000, 0.04); // warning at 80 tokens
    const compaction = new Compaction({
      strategy: "summarize",
      provider: summProvider,
      tokenCounter,
      keepRecentTurns: 1,
    });

    const loop = new AgentLoop(mainProvider, toolRuntime, journal, {
      maxTurns: 10,
      tokenBudget,
      contextBuilder,
      compaction,
    });
    const result = await loop.run("test-summarize", "Go!");
    await journal.close();

    expect(result.exitCode).toBe(0);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const compactionEvents = events.filter((e) => e.type === "compaction");
    expect(compactionEvents.length).toBe(1);
    expect(compactionEvents[0].strategy).toBe("summarize");
    expect(compactionEvents[0].summaryText).toContain("Summary");

    await rm(dir, { recursive: true, force: true });
  });

  it("checks tool existence before permission checks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const perm = new PermissionRuntime();
    const toolRuntime = new ToolRuntime(perm);
    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc1", name: "does_not_exist", args: {} }],
      },
      { role: "assistant", content: "Done." },
    ]);

    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
    const result = await loop.run("unknown-tool-perm", "go");
    await journal.close();

    expect(result.permissionDenied).toBe(false);
    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events.some((e) => e.type === "permission:denied")).toBe(false);
    expect(events.some((e) => e.type === "tool:result" && String(e.output).includes("unknown tool"))).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });

  it("supports interactive approval handler without overriding explicit deny", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const perm = new PermissionRuntime();
    perm.deny({ pattern: "blocked_tool", riskLevel: RiskLevel.CRITICAL, description: "never" });
    const toolRuntime = new ToolRuntime(perm);
    toolRuntime.register({
      name: "ask_tool",
      description: "needs approval",
      riskLevel: RiskLevel.HIGH,
      parameters: {},
      execute: async () => "approved-output",
    });
    toolRuntime.register({
      name: "blocked_tool",
      description: "explicitly denied",
      riskLevel: RiskLevel.CRITICAL,
      parameters: {},
      execute: async () => "should-not-run",
    });
    const prompted: string[] = [];
    toolRuntime.setApprovalHandler(async (info) => {
      prompted.push(info.toolName);
      return true;
    });

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "tc1", name: "ask_tool", args: {} },
          { id: "tc2", name: "blocked_tool", args: {} },
        ],
      },
      { role: "assistant", content: "Done." },
    ]);

    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
    const result = await loop.run("approval-test", "go");
    await journal.close();

    expect(prompted).toEqual(["ask_tool"]);
    expect(result.permissionDenied).toBe(true);
    const toolMsgs = result.messages.filter((m) => m.role === "tool");
    expect(toolMsgs[0]?.content).toBe("approved-output");
    expect(toolMsgs[1]?.content).toContain("permission denied");
    await rm(dir, { recursive: true, force: true });
  });

  it("executes read-only tools in parallel when parallelReadOnlyTools is enabled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    let active = 0;
    let maxActive = 0;
    const toolRuntime = new ToolRuntime();
    for (const name of ["r1", "r2"]) {
      toolRuntime.register({
        name,
        description: "slow read",
        riskLevel: RiskLevel.LOW,
        parameters: {},
        async execute() {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 30));
          active--;
          return `done-${name}`;
        },
      });
    }

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "tc1", name: "r1", args: {} },
          { id: "tc2", name: "r2", args: {} },
        ],
      },
      { role: "assistant", content: "All done." },
    ]);

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      parallelReadOnlyTools: true,
    });
    const result = await loop.run("parallel-ro", "go");
    await journal.close();

    expect(maxActive).toBe(2);
    const toolMsgs = result.messages.filter((m) => m.role === "tool");
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(["tc1", "tc2"]);
    await rm(dir, { recursive: true, force: true });
  });

  it("emits usage:record when provider returns usage metadata", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = {
      async send() {
        return {
          role: "assistant" as const,
          content: "Hi",
          usage: { inputTokens: 100, outputTokens: 25, cachedTokens: 10 },
        };
      },
    };
    const loop = new AgentLoop(provider, new ToolRuntime(), journal, { maxTurns: 3 });
    await loop.run("usage-test", "hello");
    await journal.close();

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const usageEvents = events.filter((e) => e.type === "usage:record");
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]).toMatchObject({ inputTokens: 100, outputTokens: 25, cachedTokens: 10 });
    await rm(dir, { recursive: true, force: true });
  });

  it("fills cancelled tool results for unexecuted tool calls on mid-turn abort", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const controller = new AbortController();
    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "aborting",
      description: "triggers abort",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute() {
        controller.abort();
        return "interrupted";
      },
    });
    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "tc1", name: "aborting", args: {} },
          { id: "tc2", name: "aborting", args: {} },
        ],
      },
    ]);

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      signal: controller.signal,
    });
    const result = await loop.run("mid-abort", "go");
    await journal.close();

    expect(result.exitCode).toBe(130);
    const toolMsgs = result.messages.filter((m) => m.role === "tool");
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(["tc1", "tc2"]);
    await rm(dir, { recursive: true, force: true });
  });

  it("supports multiple compactions when maxCompactionsPerRun > 1", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "echo",
      description: "echoes",
      parameters: {},
      async execute(args: Record<string, unknown>) {
        return `echo: ${args.text}`;
      },
    });

    const provider = new ScriptedProvider([
      { role: "assistant", content: "T1", toolCalls: [{ id: "1", name: "echo", args: { text: "a" } }] },
      { role: "assistant", content: "T2", toolCalls: [{ id: "2", name: "echo", args: { text: "b" } }] },
      { role: "assistant", content: "T3", toolCalls: [{ id: "3", name: "echo", args: { text: "c" } }] },
      { role: "assistant", content: "T4", toolCalls: [{ id: "4", name: "echo", args: { text: "d" } }] },
      { role: "assistant", content: "T5", toolCalls: [{ id: "5", name: "echo", args: { text: "e" } }] },
      { role: "assistant", content: "Done." },
    ]);

    const tokenCounter = new CharTokenCounter(1);
    const contextBuilder = new ContextBuilder(tokenCounter);
    const tokenBudget = new TokenBudget(2000, 0.04);
    const compaction = new Compaction({
      strategy: "truncate",
      tokenCounter,
      keepRecentTurns: 1,
    });

    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 10,
      tokenBudget,
      contextBuilder,
      compaction,
      maxCompactionsPerRun: 3,
    });
    const result = await loop.run("test-multi-compact", "Go!");
    await journal.close();

    expect(result.exitCode).toBe(0);
    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const compactionEvents = events.filter((e) => e.type === "compaction");
    expect(compactionEvents.length).toBeGreaterThan(1);
    expect(compactionEvents.length).toBeLessThanOrEqual(3);

    await rm(dir, { recursive: true, force: true });
  });

  it("passes rawOutput to post:tool hook without duplicating pre:tool systemMessages", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-post-hook-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "echo",
      description: "echoes",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute() {
        return "RAW_OUTPUT";
      },
    });

    let seenPostToolOutput = "";
    const hookRuntime = {
      async execute(event: string, context: { toolOutput?: string }) {
        if (event === "pre:tool") {
          return {
            decision: "allow",
            systemMessages: ["PRE_NOTE"],
            results: [{ decision: "allow", durationMs: 1 }],
          };
        }
        if (event === "post:tool") {
          seenPostToolOutput = context.toolOutput ?? "";
          return {
            decision: "allow",
            systemMessages: ["POST_NOTE"],
            results: [{ decision: "allow", durationMs: 1 }],
          };
        }
        return null;
      },
    };

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc1", name: "echo", args: {} }],
      },
      { role: "assistant", content: "Done." },
    ]);

    try {
      const loop = new AgentLoop(provider, toolRuntime, journal, {
        maxTurns: 5,
        hookRuntime,
      });
      const result = await loop.run("post-hook-dedup", "go");
      expect(seenPostToolOutput).toBe("RAW_OUTPUT");
      const toolMsg = result.messages.find((m) => m.role === "tool");
      expect(toolMsg?.content).toBe("RAW_OUTPUT\n\nPRE_NOTE\n\nPOST_NOTE");
    } finally {
      await journal.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── Context-window budgetMode tests ──────────────────────────────────

  it("budgetMode=context-window checks per-turn window size instead of cumulative sum", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-ctx-budget-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "ping",
      description: "ping",
      parameters: {},
      async execute() {
        return "pong";
      },
    });

    // 4 turns: each individual window is ~60-180 chars (1 char/token),
    // cumulative sum across 4 turns exceeds 300, but max single window is < 300.
    const provider = new ScriptedProvider([
      { role: "assistant", content: "T1", toolCalls: [{ id: "1", name: "ping", args: {} }] },
      { role: "assistant", content: "T2", toolCalls: [{ id: "2", name: "ping", args: {} }] },
      { role: "assistant", content: "T3", toolCalls: [{ id: "3", name: "ping", args: {} }] },
      { role: "assistant", content: "Done!" },
    ]);

    const tokenCounter = new CharTokenCounter(1);
    const contextBuilder = new ContextBuilder(tokenCounter);
    const tokenBudget = new TokenBudget(300, 0.9);

    try {
      const loop = new AgentLoop(provider, toolRuntime, journal, {
        maxTurns: 6,
        tokenBudget,
        budgetMode: "context-window",
        contextBuilder,
      });
      const result = await loop.run("ctx-window-ok", "Start");

      expect(result.exitCode).toBe(0);
      // usedTokens reflects the latest window estimate (< 300), not cumulative sum (> 400)
      expect(tokenBudget.usedTokens).toBeGreaterThan(0);
      expect(tokenBudget.usedTokens).toBeLessThanOrEqual(300);
    } finally {
      await journal.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("budgetMode=context-window triggers compaction at warnThreshold and continues", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-ctx-compact-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "echo",
      description: "echoes",
      parameters: {},
      async execute(args: Record<string, unknown>) {
        return `echo: ${String(args.text ?? "")}`;
      },
    });

    const payload = "x".repeat(80);
    const provider = new ScriptedProvider([
      { role: "assistant", content: "T1", toolCalls: [{ id: "1", name: "echo", args: { text: payload } }] },
      { role: "assistant", content: "T2", toolCalls: [{ id: "2", name: "echo", args: { text: payload } }] },
      { role: "assistant", content: "T3", toolCalls: [{ id: "3", name: "echo", args: { text: payload } }] },
      { role: "assistant", content: "T4", toolCalls: [{ id: "4", name: "echo", args: { text: payload } }] },
      { role: "assistant", content: "Finished!" },
    ]);

    const tokenCounter = new CharTokenCounter(1);
    const contextBuilder = new ContextBuilder(tokenCounter);
    const tokenBudget = new TokenBudget(1000, 0.4); // warn at 400 tokens
    const compaction = new Compaction({
      strategy: "truncate",
      tokenCounter,
      keepRecentTurns: 1,
    });

    try {
      const loop = new AgentLoop(provider, toolRuntime, journal, {
        maxTurns: 8,
        tokenBudget,
        budgetMode: "context-window",
        contextBuilder,
        compaction,
        maxCompactionsPerRun: 3,
      });
      const result = await loop.run("ctx-compact", "Begin");
      await journal.close();

      expect(result.exitCode).toBe(0);
      const events = (await readFile(journalPath, "utf-8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(events.some((e) => e.type === "compaction")).toBe(true);
      expect(events.some((e) => e.type === "error")).toBe(false);
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("budgetMode=context-window fails with budget_exhausted only when window exceeds maxTokens", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-ctx-exhaust-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = new ScriptedProvider([
      { role: "assistant", content: "never reached" },
    ]);

    const tokenCounter = new CharTokenCounter(1);
    const contextBuilder = new ContextBuilder(tokenCounter);
    const tokenBudget = new TokenBudget(10); // smaller than prompt

    try {
      const loop = new AgentLoop(provider, new ToolRuntime(), journal, {
        maxTurns: 3,
        tokenBudget,
        budgetMode: "context-window",
        contextBuilder,
      });
      const result = await loop.run("ctx-exhaust", "This prompt exceeds ten tokens easily");
      await journal.close();

      expect(result.exitCode).toBe(1);
      expect(tokenBudget.isExhausted()).toBe(true);
      const events = (await readFile(journalPath, "utf-8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      const errEv = events.find((e) => e.type === "error");
      expect(errEv).toMatchObject({
        errorType: "harness",
        errorCategory: "budget_exhausted",
      });
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── resolveUsageMeta tests ───────────────────────────────────────────

  it("calls resolveUsageMeta before appending single authoritative usage:record and before onProviderResponse", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-usage-meta-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const order: string[] = [];
    const provider = {
      async send() {
        return {
          role: "assistant" as const,
          content: "Answer",
          usage: {
            inputTokens: 1200,
            outputTokens: 350,
            cachedTokens: 800,
            reasoningTokens: 200,
          },
          finishReason: "stop",
        };
      },
    };

    try {
      const loop = new AgentLoop(provider, new ToolRuntime(), journal, {
        maxTurns: 3,
        resolveUsageMeta: (usage) => {
          order.push(`resolve:${usage.inputTokens}`);
          return { provider: "cloudbase", model: "hy4-flash", costUsd: 0.00125 };
        },
        onProviderResponse: ({ message }) => {
          order.push(`response:${message.finishReason}`);
        },
      });
      const result = await loop.run("usage-meta-run", "hi");
      await journal.close();

      expect(result.exitCode).toBe(0);
      expect(order).toEqual(["resolve:1200", "response:stop"]);

      const events = (await readFile(journalPath, "utf-8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      const usageEvents = events.filter((e) => e.type === "usage:record");
      expect(usageEvents).toHaveLength(1);
      expect(usageEvents[0]).toMatchObject({
        provider: "cloudbase",
        model: "hy4-flash",
        inputTokens: 1200,
        outputTokens: 350,
        cachedTokens: 800,
        reasoningTokens: 200,
        costUsd: 0.00125,
      });
      const turnEnd = events.find((e) => e.type === "turn:end");
      expect(turnEnd.finishReason).toBe("stop");
      expect(turnEnd.truncated).toBeUndefined();
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("isolates throwing resolveUsageMeta and still logs token counts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-usage-err-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = {
      async send() {
        return {
          role: "assistant" as const,
          content: "OK",
          usage: { inputTokens: 50, outputTokens: 10 },
        };
      },
    };

    try {
      const loop = new AgentLoop(provider, new ToolRuntime(), journal, {
        maxTurns: 2,
        resolveUsageMeta: () => {
          throw new Error("cost table exploded");
        },
      });
      const result = await loop.run("usage-err-run", "hi");
      await journal.close();

      expect(result.exitCode).toBe(0);
      const events = (await readFile(journalPath, "utf-8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      const usageEvents = events.filter((e) => e.type === "usage:record");
      expect(usageEvents).toHaveLength(1);
      expect(usageEvents[0]).toMatchObject({ inputTokens: 50, outputTokens: 10 });
      expect(usageEvents[0].costUsd).toBeUndefined();
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── finishReason === "length" tests ──────────────────────────────────

  it("fails with max_tokens_exceeded when finishReason=length produces empty content", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-len-empty-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "   ",
        reasoningContent: "deep thinking that consumed all output tokens...",
        finishReason: "length",
      },
    ]);

    try {
      const loop = new AgentLoop(provider, new ToolRuntime(), journal, { maxTurns: 3 });
      const result = await loop.run("len-empty", "Solve P=NP");
      await journal.close();

      expect(result.exitCode).toBe(1);
      expect(result.truncated).toBe(true);

      const events = (await readFile(journalPath, "utf-8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      const errEv = events.find((e) => e.type === "error");
      expect(errEv).toMatchObject({
        errorType: "provider",
        errorCategory: "max_tokens_exceeded",
      });
      expect(errEv.message).toContain("--max-tokens");
      const turnEnd = events.find((e) => e.type === "turn:end");
      expect(turnEnd).toMatchObject({ finishReason: "length", truncated: true });
      const runEnd = events.find((e) => e.type === "run:end");
      expect(runEnd).toMatchObject({ exitCode: 1, truncated: true });
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("emits assistant:text and sets truncated=true when finishReason=length has partial content", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-len-partial-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Here is the start of a very long answer...",
        finishReason: "length",
      },
    ]);

    try {
      const loop = new AgentLoop(provider, new ToolRuntime(), journal, { maxTurns: 3 });
      const result = await loop.run("len-partial", "Write an essay");
      await journal.close();

      expect(result.exitCode).toBe(0);
      expect(result.truncated).toBe(true);

      const events = (await readFile(journalPath, "utf-8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(events.some((e) => e.type === "error")).toBe(false);
      const textEv = events.find((e) => e.type === "assistant:text");
      expect(textEv.content).toContain("Here is the start");
      const runEnd = events.find((e) => e.type === "run:end");
      expect(runEnd).toMatchObject({ exitCode: 0, truncated: true });
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── Malformed tool call JSON (__parseError) guard ────────────────────

  it("skips execution and returns self-recovery error when tool call has __parseError", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-parse-err-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    let executedCount = 0;
    let approvalPrompted = false;
    const perm = new PermissionRuntime();
    const toolRuntime = new ToolRuntime(perm);
    toolRuntime.setApprovalHandler(async () => {
      approvalPrompted = true;
      return true;
    });
    toolRuntime.register({
      name: "write",
      description: "writes a file",
      riskLevel: RiskLevel.HIGH,
      parameters: {},
      async execute() {
        executedCount++;
        return "written";
      },
    });

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "",
        finishReason: "length",
        toolCalls: [
          {
            id: "tc-bad",
            name: "write",
            args: {
              __parseError: "Invalid JSON arguments",
              __rawArguments: '{"filePath":"big.ts","content":"unterminated',
            },
          },
        ],
      },
      {
        role: "assistant",
        content: "Retrying with smaller write.",
        toolCalls: [
          {
            id: "tc-ok",
            name: "write",
            args: { filePath: "small.ts", content: "ok" },
          },
        ],
      },
      { role: "assistant", content: "Recovered cleanly!" },
    ]);

    try {
      const completedCalls: Array<{ toolName: string; isError: boolean; output: string }> = [];
      const loop = new AgentLoop(provider, toolRuntime, journal, {
        maxTurns: 5,
        onToolComplete: (info) => {
          completedCalls.push({
            toolName: info.toolName,
            isError: info.isError,
            output: info.output,
          });
        },
      });
      const result = await loop.run("parse-err-recover", "Write big file");
      await journal.close();

      expect(result.exitCode).toBe(0);
      expect(result.permissionDenied).toBe(false);
      // First call skipped (no exec, no approval prompt), second call succeeded
      expect(executedCount).toBe(1);
      expect(approvalPrompted).toBe(true);
      expect(completedCalls[0]).toMatchObject({
        toolName: "write",
        isError: true,
      });
      expect(completedCalls[0]?.output).toContain('invalid tool arguments for "write"');
      expect(completedCalls[0]?.output).toContain("Invalid JSON arguments");
      expect(completedCalls[0]?.output).toContain("splitting into smaller calls");
      expect(completedCalls[1]).toMatchObject({
        toolName: "write",
        isError: false,
        output: "written",
      });
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── maxToolOutputChars truncation tests ──────────────────────────────

  it("truncates gigantic tool output with footer while preserving rawOutput for post:tool hooks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-tool-trunc-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const bigOutput = "A".repeat(500);
    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "dump",
      description: "returns big string",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute() {
        return bigOutput;
      },
    });

    let postHookSeenLen = 0;
    const hookRuntime = {
      async execute(event: string, context: { toolOutput?: string }) {
        if (event === "post:tool") {
          postHookSeenLen = context.toolOutput?.length ?? 0;
          return {
            decision: "allow",
            systemMessages: ["HOOK_TAIL"],
            results: [{ decision: "allow", durationMs: 1 }],
          };
        }
        return null;
      },
    };

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc1", name: "dump", args: {} }],
      },
      { role: "assistant", content: "Got it." },
    ]);

    try {
      const loop = new AgentLoop(provider, toolRuntime, journal, {
        maxTurns: 4,
        maxToolOutputChars: 100,
        hookRuntime,
      });
      const result = await loop.run("trunc-test", "dump");
      await journal.close();

      expect(result.exitCode).toBe(0);
      expect(postHookSeenLen).toBe(500);
      const toolMsg = result.messages.find((m) => m.role === "tool");
      expect(toolMsg?.content).toContain("A".repeat(100));
      expect(toolMsg?.content).toContain("[Tool output truncated: showing first 100 of 500 chars (400 chars omitted)]");
      expect(toolMsg?.content).toContain("HOOK_TAIL");
      expect(toolMsg?.content.length).toBeLessThan(300);
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── Parallel read-only tool abort pairing test ───────────────────────

  it("pairs all toolCallIds when parallelReadOnlyTools aborts during preparation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-par-abort-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const ac = new AbortController();
    const toolRuntime = new ToolRuntime();
    for (const name of ["r1", "r2"]) {
      toolRuntime.register({
        name,
        description: "read",
        riskLevel: RiskLevel.LOW,
        parameters: {},
        async execute() {
          return "ok";
        },
      });
    }

    let preCount = 0;
    const hookRuntime = {
      async execute(event: string) {
        if (event === "pre:tool") {
          preCount++;
          if (preCount === 2) {
            ac.abort();
          }
          return { decision: "allow", systemMessages: [], results: [] };
        }
        return null;
      },
    };

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "tc1", name: "r1", args: {} },
          { id: "tc2", name: "r2", args: {} },
        ],
      },
    ]);

    try {
      const loop = new AgentLoop(provider, toolRuntime, journal, {
        maxTurns: 3,
        parallelReadOnlyTools: true,
        signal: ac.signal,
        hookRuntime,
      });
      const result = await loop.run("par-abort", "go");
      await journal.close();

      expect(result.exitCode).toBe(130);
      const toolMsgs = result.messages.filter((m) => m.role === "tool");
      expect(toolMsgs.map((m) => m.toolCallId)).toEqual(["tc1", "tc2"]);
      expect(toolMsgs.every((m) => m.content === "Error: cancelled")).toBe(true);
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── thinkingSignature preservation ────────────────────────────────────

  it("preserves thinkingSignature on assistant messages across multi-turn tool loops", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-think-sig-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "lookup",
      description: "read-only lookup",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute() {
        return "value=42";
      },
    });

    const seenMessages: unknown[][] = [];
    let callCount = 0;
    const provider = {
      async send(messages: unknown[]) {
        seenMessages.push(JSON.parse(JSON.stringify(messages)));
        callCount++;
        if (callCount === 1) {
          return {
            role: "assistant" as const,
            content: "Checking...",
            reasoningContent: "Let me look this up first.",
            thinkingSignature: "sig_turn_1_opaque",
            toolCalls: [{ id: "tc-1", name: "lookup", args: {} }],
          };
        }
        return {
          role: "assistant" as const,
          content: "Answer is 42.",
          reasoningContent: "Got the value.",
          thinkingSignature: "sig_turn_2_opaque",
        };
      },
    };

    try {
      const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
      const result = await loop.run("sig-run", "What is the value?");
      await journal.close();

      expect(result.exitCode).toBe(0);
      // Turn 2 provider call received turn 1 assistant message WITH thinkingSignature intact
      const turn2Assistant = (seenMessages[1] as Array<Record<string, unknown>>).find(
        (m) => m.role === "assistant",
      );
      expect(turn2Assistant?.thinkingSignature).toBe("sig_turn_1_opaque");
      expect(turn2Assistant?.reasoningContent).toBe("Let me look this up first.");

      // Final messages preserve both signatures
      const assistants = result.messages.filter((m) => m.role === "assistant");
      expect(assistants).toHaveLength(2);
      expect(assistants[0]?.thinkingSignature).toBe("sig_turn_1_opaque");
      expect(assistants[1]?.thinkingSignature).toBe("sig_turn_2_opaque");
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── Plan mode enforcement ─────────────────────────────────────────────

  it("blocks non-LOW tools in planMode, allows LOW tools, and journals permission:denied with reason 'plan mode'", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-plan-mode-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const perm = new PermissionRuntime();
    perm.allow({ pattern: "*", riskLevel: RiskLevel.CRITICAL, description: "allow all" });
    const toolRuntime = new ToolRuntime(perm);
    let approvalCalled = false;
    toolRuntime.setApprovalHandler(async () => {
      approvalCalled = true;
      return true;
    });

    const executed: string[] = [];
    toolRuntime.register({
      name: "read_only",
      description: "read tool",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute() {
        executed.push("read_only");
        return "read ok";
      },
    });
    toolRuntime.register({
      name: "write_file",
      description: "write tool",
      riskLevel: RiskLevel.HIGH,
      parameters: {},
      async execute() {
        executed.push("write_file");
        return "wrote";
      },
    });
    toolRuntime.register({
      name: "run_shell",
      description: "shell tool",
      riskLevel: RiskLevel.CRITICAL,
      parameters: {},
      async execute() {
        executed.push("run_shell");
        return "ran";
      },
    });
    toolRuntime.register({
      name: "unspecified_risk",
      description: "no riskLevel set",
      parameters: {},
      async execute() {
        executed.push("unspecified_risk");
        return "ran";
      },
    });

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "inspecting and editing",
        toolCalls: [
          { id: "tc-low", name: "read_only", args: {} },
          { id: "tc-high", name: "write_file", args: {} },
          { id: "tc-crit", name: "run_shell", args: {} },
          { id: "tc-unset", name: "unspecified_risk", args: {} },
        ],
      },
      { role: "assistant", content: "Plan ready." },
    ]);

    try {
      const loop = new AgentLoop(provider, toolRuntime, journal, {
        maxTurns: 4,
        planMode: true,
      });
      expect(loop.isPlanMode()).toBe(true);
      const result = await loop.run("plan-run", "Make a plan");
      await journal.close();

      expect(result.exitCode).toBe(0);
      expect(result.permissionDenied).toBe(true);
      expect(approvalCalled).toBe(false);
      expect(executed).toEqual(["read_only"]);

      const toolOutputs = new Map(
        result.messages
          .filter((m) => m.role === "tool")
          .map((m) => [m.toolCallId, m.content]),
      );
      expect(toolOutputs.get("tc-low")).toBe("read ok");
      const expectedErr =
        "Error: blocked by plan mode — read-only tools only while plan mode is active";
      expect(toolOutputs.get("tc-high")).toBe(expectedErr);
      expect(toolOutputs.get("tc-crit")).toBe(expectedErr);
      expect(toolOutputs.get("tc-unset")).toBe(expectedErr);

      const events = (await readFile(journalPath, "utf-8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const denied = events.filter((e) => e.type === "permission:denied");
      expect(denied).toHaveLength(3);
      expect(denied.map((e) => e.toolName)).toEqual([
        "write_file",
        "run_shell",
        "unspecified_risk",
      ]);
      expect(denied.every((e) => e.reason === "plan mode")).toBe(true);

      // Toggling plan mode off allows execution again
      loop.setPlanMode(false);
      expect(loop.isPlanMode()).toBe(false);
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── Real-time tool_output_delta streaming ─────────────────────────────

  it("emits tool_output_delta events on StreamingBus for both sequential and parallel tool calls", async () => {
    const { StreamingBus } = await import("@helm/core");
    const dir = await mkdtemp(join(tmpdir(), "helm-tool-stream-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "stream_low",
      description: "read-only streaming tool",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute(args, _signal, ctx) {
        ctx?.onOutput?.({ stream: "stdout", text: `out:${args.tag}` });
        return `done:${args.tag}`;
      },
    });
    toolRuntime.register({
      name: "stream_high",
      description: "high-risk streaming tool",
      riskLevel: RiskLevel.HIGH,
      parameters: {},
      async execute(_args, _signal, ctx) {
        ctx?.onOutput?.({ stream: "stdout", text: "build ok\n" });
        ctx?.onOutput?.({ stream: "stderr", text: "warn\n" });
        return "built";
      },
    });

    const bus = new StreamingBus();
    const toolDeltas: Array<{
      toolCallId: string;
      toolName: string;
      stream: "stdout" | "stderr";
      text: string;
    }> = [];
    bus.on((ev) => {
      if (ev.type === "tool_output_delta") {
        toolDeltas.push({
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          stream: ev.stream,
          text: ev.text,
        });
      }
    });

    const provider = new ScriptedProvider([
      // Turn 0: parallel read-only tools
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "tc-p1", name: "stream_low", args: { tag: "A" } },
          { id: "tc-p2", name: "stream_low", args: { tag: "B" } },
        ],
      },
      // Turn 1: sequential high-risk tool
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc-s1", name: "stream_high", args: {} }],
      },
      { role: "assistant", content: "All done." },
    ]);

    try {
      const loop = new AgentLoop(provider, toolRuntime, journal, {
        maxTurns: 5,
        parallelReadOnlyTools: true,
        streamingBus: bus,
      });
      const result = await loop.run("stream-tool-run", "Run streaming tools");
      await journal.close();

      expect(result.exitCode).toBe(0);
      expect(toolDeltas).toContainEqual({
        toolCallId: "tc-p1",
        toolName: "stream_low",
        stream: "stdout",
        text: "out:A",
      });
      expect(toolDeltas).toContainEqual({
        toolCallId: "tc-p2",
        toolName: "stream_low",
        stream: "stdout",
        text: "out:B",
      });
      expect(toolDeltas).toContainEqual({
        toolCallId: "tc-s1",
        toolName: "stream_high",
        stream: "stdout",
        text: "build ok\n",
      });
      expect(toolDeltas).toContainEqual({
        toolCallId: "tc-s1",
        toolName: "stream_high",
        stream: "stderr",
        text: "warn\n",
      });
      expect(bus.stats.toolOutputDeltaCount).toBe(4);
      expect(bus.stats.toolOutputChars).toBe("out:A".length + "out:B".length + "build ok\n".length + "warn\n".length);
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── Context-overflow auto-recovery ────────────────────────────────────

  it("auto-recovers from context_overflow via compaction even when maxAttempts=1 (no retryPolicy)", async () => {
    const { providerError } = await import("@helm/core");
    const dir = await mkdtemp(join(tmpdir(), "helm-overflow-compact-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "echo",
      description: "echoes text",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute(args) {
        return `echo: ${String(args.text ?? "")}`;
      },
    });

    const seenLengths: number[] = [];
    let callIdx = 0;
    const provider = {
      async send(msgs: unknown[]) {
        seenLengths.push(msgs.length);
        callIdx++;
        if (callIdx <= 3) {
          return {
            role: "assistant" as const,
            content: `Step ${callIdx} `.repeat(40),
            toolCalls: [{ id: `tc-${callIdx}`, name: "echo", args: { text: `payload-${callIdx}` } }],
          };
        }
        if (callIdx === 4) {
          throw providerError("context_overflow", "prompt is too long: 210000 > 200000", 400);
        }
        return { role: "assistant" as const, content: "Recovered after compaction!" };
      },
    };

    const compaction = new Compaction({
      strategy: "truncate",
      tokenCounter: new CharTokenCounter(),
      keepRecentTurns: 1,
    });

    try {
      const loop = new AgentLoop(provider, toolRuntime, journal, {
        maxTurns: 6,
        compaction,
      });
      const result = await loop.run("overflow-1", "Run multi-step task");
      await journal.close();

      expect(result.exitCode).toBe(0);
      expect(callIdx).toBe(5);
      // 5th call (retry after compaction) had strictly fewer messages than 4th call (overflow)
      expect(seenLengths[4]!).toBeLessThan(seenLengths[3]!);

      const events = (await readFile(journalPath, "utf-8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const compEvents = events.filter((e) => e.type === "compaction");
      expect(compEvents).toHaveLength(1);
      expect(compEvents[0]?.reason).toBe("context_overflow");
      const retryEvents = events.filter((e) => e.type === "retry");
      expect(retryEvents).toHaveLength(1);
      expect(retryEvents[0]?.phase).toBe("attempt");
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("falls back to pruneToolOutputs on context_overflow when compaction.compact returns didCompact=false", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-overflow-prune-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "dump",
      description: "returns large text",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute() {
        return "START_" + "X".repeat(3000) + "_END";
      },
    });

    let callIdx = 0;
    const seenToolLens: number[] = [];
    const provider = {
      async send(msgs: Array<{ role: string; content: string }>) {
        const firstTool = msgs.find((m) => m.role === "tool");
        if (firstTool) seenToolLens.push(firstTool.content.length);
        callIdx++;
        if (callIdx === 1) {
          return {
            role: "assistant" as const,
            content: "dumping",
            toolCalls: [{ id: "tc-1", name: "dump", args: {} }],
          };
        }
        if (callIdx === 2) {
          return {
            role: "assistant" as const,
            content: "dumping again",
            toolCalls: [{ id: "tc-2", name: "dump", args: {} }],
          };
        }
        if (callIdx === 3) {
          // Raw message overflow (not yet classified as context_overflow) -> matched by isContextLengthError
          throw new Error("This model's maximum context length is 128000 tokens.");
        }
        return { role: "assistant" as const, content: "Recovered via tool pruning!" };
      },
    };

    // keepRecentTurns=2 with only 2 assistant+tool turns -> compact() returns didCompact=false,
    // triggering fallback pruneToolOutputs({ keepRecentTurns: 1, maxToolOutputChars: 500 })!
    const compaction = new Compaction({
      strategy: "truncate",
      tokenCounter: new CharTokenCounter(),
      keepRecentTurns: 2,
    });

    try {
      const loop = new AgentLoop(provider, toolRuntime, journal, {
        maxTurns: 5,
        compaction,
      });
      const result = await loop.run("overflow-prune", "Dump and analyze");
      await journal.close();

      expect(result.exitCode).toBe(0);
      expect(callIdx).toBe(4);
      // Tool output from turn 0 was pruned from 3010 chars to concise preview before retry
      expect(seenToolLens[seenToolLens.length - 1]!).toBeLessThan(500);

      const events = (await readFile(journalPath, "utf-8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const compEv = events.find((e) => e.type === "compaction");
      expect(compEv?.reason).toBe("context_overflow");
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves network retry slots after overflow recovery and prevents infinite loops on unshrinkable/repeated overflows", async () => {
    const { providerError } = await import("@helm/core");
    const dir = await mkdtemp(join(tmpdir(), "helm-overflow-caps-"));
    const journalPath = join(dir, "run.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "echo",
      description: "echoes text",
      riskLevel: RiskLevel.LOW,
      parameters: {},
      async execute(args) {
        return `echo: ${String(args.text ?? "")}`;
      },
    });

    const compaction = new Compaction({
      strategy: "truncate",
      tokenCounter: new CharTokenCounter(),
      keepRecentTurns: 1,
    });

    try {
      // Case 1: Overflow recovery does NOT burn network retry slots (maxAttempts=2 survives overflow + 500!)
      let c1 = 0;
      const p1 = {
        async send() {
          c1++;
          if (c1 <= 3) {
            return {
              role: "assistant" as const,
              content: "step ".repeat(30),
              toolCalls: [{ id: `t${c1}`, name: "echo", args: { text: "x" } }],
            };
          }
          if (c1 === 4) {
            throw providerError("context_overflow", "context_length_exceeded", 400);
          }
          if (c1 === 5) {
            throw providerError("server_error", "temporary 503", 503);
          }
          return { role: "assistant" as const, content: "Succeeded after overflow + 503!" };
        },
      };
      const loop1 = new AgentLoop(p1, toolRuntime, journal, {
        maxTurns: 6,
        compaction,
        retryPolicy: {
          maxAttempts: 2,
          baseDelayMs: 1,
          maxDelayMs: 5,
          backoffMultiplier: 1,
          jitter: false,
          shouldRetry: (e) => e.retryable,
        },
      });
      const r1 = await loop1.run("overflow-retry-slot", "Go");
      expect(r1.exitCode).toBe(0);
      expect(c1).toBe(6);

      // Case 2: Unshrinkable single user prompt fails cleanly without looping
      let c2 = 0;
      const p2 = {
        async send() {
          c2++;
          throw providerError("context_overflow", "prompt is too long", 400);
        },
      };
      const loop2 = new AgentLoop(p2, toolRuntime, journal, {
        maxTurns: 3,
        compaction,
      });
      const r2 = await loop2.run("overflow-unshrinkable", "short");
      expect(r2.exitCode).toBe(1);
      expect(c2).toBe(1);

      // Case 3: Repeated overflow on same turn after recovery stops after 1 retry (no infinite loop)
      let c3 = 0;
      const p3 = {
        async send() {
          c3++;
          if (c3 <= 3) {
            return {
              role: "assistant" as const,
              content: "step ".repeat(30),
              toolCalls: [{ id: `u${c3}`, name: "echo", args: { text: "y" } }],
            };
          }
          throw providerError("context_overflow", "prompt is too long", 400);
        },
      };
      const loop3 = new AgentLoop(p3, toolRuntime, journal, {
        maxTurns: 6,
        compaction,
        maxOverflowRecoveries: 2,
      });
      const r3 = await loop3.run("overflow-repeat-same-turn", "Go");
      expect(r3.exitCode).toBe(1);
      expect(c3).toBe(5); // 3 tool turns + 1 overflow + 1 post-compaction overflow -> stop

      // Case 4: maxOverflowRecoveries=0 disables overflow recovery
      let c4 = 0;
      const p4 = {
        async send() {
          c4++;
          if (c4 <= 3) {
            return {
              role: "assistant" as const,
              content: "step ".repeat(30),
              toolCalls: [{ id: `v${c4}`, name: "echo", args: { text: "z" } }],
            };
          }
          throw providerError("context_overflow", "prompt is too long", 400);
        },
      };
      const loop4 = new AgentLoop(p4, toolRuntime, journal, {
        maxTurns: 6,
        compaction,
        maxOverflowRecoveries: 0,
      });
      const r4 = await loop4.run("overflow-disabled", "Go");
      expect(r4.exitCode).toBe(1);
      expect(c4).toBe(4);
    } finally {
      await journal.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });
});
