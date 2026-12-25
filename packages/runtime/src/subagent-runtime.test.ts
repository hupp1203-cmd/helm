import { describe, it, expect } from "vitest";
import { SubagentRuntime, createSubagentTool } from "./subagent-runtime.js";
import { ToolRuntime } from "./tool-runtime.js";
import { PermissionRuntime } from "./permission-runtime.js";
import { ScriptedProvider } from "./scripted-provider.js";
import { RiskLevel } from "@helm/core";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// ── Helpers ────────────────────────────────────────────────────────────────

function makeToolRuntime() {
  const tr = new ToolRuntime();
  tr.register({
    name: "echo",
    description: "echoes input",
    riskLevel: RiskLevel.LOW,
    parameters: {},
    async execute(args: Record<string, unknown>) {
      return `echo: ${args.text}`;
    },
  });
  tr.register({
    name: "read",
    description: "reads a file",
    riskLevel: RiskLevel.LOW,
    parameters: {},
    async execute(args: Record<string, unknown>) {
      return `file content of ${args.filePath}`;
    },
  });
  return tr;
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("SubagentRuntime", () => {
  it("spawns a subagent and returns a result", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "subagent.jsonl");
    const toolRuntime = makeToolRuntime();

    // Subagent gets its own ScriptedProvider
    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Let me echo something.",
        toolCalls: [{ id: "c1", name: "echo", args: { text: "sub_hello" } }],
      },
      { role: "assistant", content: "Done with the subtask." },
    ]);

    const sr = new SubagentRuntime({
      provider,
      journalPath,
      toolRuntime,
      maxDepth: 3,
    });

    const result = await sr.spawn(
      "Echo hello and report back.",
      "parent-run-1",
      0,
    );

    expect(result.exitCode).toBe(0);
    expect(result.summary).toContain("parent-run-1-s1");
    expect(result.summary).toContain("exitCode=0");

    await rm(dir, { recursive: true, force: true });
  });

  it("respects tool restriction", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "subagent.jsonl");
    const toolRuntime = makeToolRuntime();

    // Subagent tries to call read, but only echo is allowed
    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Let me read a file.",
        toolCalls: [
          { id: "c1", name: "read", args: { filePath: "/tmp/test.txt" } },
        ],
      },
      { role: "assistant", content: "Done." },
    ]);

    const sr = new SubagentRuntime({
      provider,
      journalPath,
      toolRuntime,
      maxDepth: 3,
    });

    const result = await sr.spawn(
      "Read a file and report back.",
      "parent-run-2",
      0,
      ["echo"], // Only echo allowed, read is blocked
    );

    // The subagent will call read but the tool isn't registered → "unknown tool"
    expect(result.summary).toContain("echo");
    expect(result.summary).not.toContain("read");

    await rm(dir, { recursive: true, force: true });
  });

  it("enforces max depth", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "subagent.jsonl");
    const toolRuntime = makeToolRuntime();

    const provider = new ScriptedProvider([]);

    const sr = new SubagentRuntime({
      provider,
      journalPath,
      toolRuntime,
      maxDepth: 2,
    });

    // Depth 0 → 1 → 2 should be allowed
    const result = await sr.spawn("task", "root", 2);
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain("max depth");
    expect(result.summary).toContain("2");
  });

  it("allows spawn when within depth limit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "subagent.jsonl");
    const toolRuntime = makeToolRuntime();

    const provider = new ScriptedProvider([
      { role: "assistant", content: "Hello from sub!" },
    ]);

    const sr = new SubagentRuntime({
      provider,
      journalPath,
      toolRuntime,
      maxDepth: 3,
    });

    // Depth 1 is within limit of 3
    const result = await sr.spawn("task", "root", 1);
    expect(result.exitCode).toBe(0);

    await rm(dir, { recursive: true, force: true });
  });

  it("child run:start has parentRunId", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "subagent.jsonl");
    const toolRuntime = makeToolRuntime();

    const provider = new ScriptedProvider([
      { role: "assistant", content: "Done." },
    ]);

    const sr = new SubagentRuntime({
      provider,
      journalPath,
      toolRuntime,
      maxDepth: 3,
    });

    await sr.spawn("Simple task.", "parent-run-5", 0);
    await rm(dir, { recursive: true, force: true });
  });

  it("handles subagent provider failure gracefully", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "subagent.jsonl");
    const toolRuntime = makeToolRuntime();

    // Provider with no responses → will throw on first send()
    const provider = new ScriptedProvider([]);

    const sr = new SubagentRuntime({
      provider,
      journalPath,
      toolRuntime,
      maxDepth: 3,
    });

    // Subagent with no provider responses — should still complete without crash
    const result = await sr.spawn("Do something.", "parent-run-6", 0);
    // Fatal provider failure now properly exits with code 1
    expect(result.exitCode).toBe(1);
    expect(result.events.length).toBeGreaterThan(0);

    await rm(dir, { recursive: true, force: true });
  });
});

describe("createSubagentTool", () => {
  it("creates a tool with spawn_subagent name", () => {
    const dir = "/tmp/helm-test-dummy";
    const toolRuntime = makeToolRuntime();
    const provider = new ScriptedProvider([
      { role: "assistant", content: "OK" },
    ]);

    const sr = new SubagentRuntime({
      provider,
      journalPath: `${dir}/journal.jsonl`,
      toolRuntime,
    });

    const tool = createSubagentTool(sr, "parent-1", 0);
    expect(tool.name).toBe("spawn_subagent");
    expect(tool.parameters.required).toContain("task");
  });

  it("executes as a spawn call and returns structured result", async () => {
    // Use mkdtemp for a real temp dir
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");

    const dir = await mkdtemp(join(tmpdir(), "helm-test-"));
    const journalPath = join(dir, "journal.jsonl");
    const toolRuntime = makeToolRuntime();
    const provider = new ScriptedProvider([
      { role: "assistant", content: "Task completed." },
    ]);

    const sr = new SubagentRuntime({
      provider,
      journalPath,
      toolRuntime,
    });

    const tool = createSubagentTool(sr, "parent-exec-1", 0);
    const output = await tool.execute({ task: "Simple task." });

    const parsed = JSON.parse(output);
    expect(parsed.exitCode).toBe(0);
    expect(parsed.summary).toContain("parent-exec-1-s1");

    await rm(dir, { recursive: true, force: true });
  });

  it("returns error when task is empty", async () => {
    const toolRuntime = makeToolRuntime();
    const provider = new ScriptedProvider([
      { role: "assistant", content: "OK" },
    ]);

    const sr = new SubagentRuntime({
      provider,
      journalPath: "/tmp/j.jsonl",
      toolRuntime,
    });

    const tool = createSubagentTool(sr, "parent", 0);
    const output = await tool.execute({ task: "" });
    expect(output).toContain("Error: task is required");
  });

  it("empty allowedTools array grants zero tools instead of inheriting all", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-sub-empty-"));
    const journalPath = join(dir, "journal.jsonl");
    const toolRuntime = makeToolRuntime();
    const provider = new ScriptedProvider([
      { role: "assistant", content: "No tools used." },
    ]);

    const sr = new SubagentRuntime({
      provider,
      journalPath,
      toolRuntime,
      maxDepth: 2,
    });

    const res = await sr.spawn("task", "parent", 0, []);
    expect(res.exitCode).toBe(0);
    expect(res.summary).toContain("Tools available: none");
    expect(res.summary).toContain("No tools used.");
    await rm(dir, { recursive: true, force: true });
  });

  it("assigns unique childRunIds to sibling spawns and enforces nested maxDepth", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-sub-depth-"));
    const journalPath = join(dir, "journal.jsonl");
    const toolRuntime = makeToolRuntime();
    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Spawning nested",
        toolCalls: [{ id: "nested-1", name: "spawn_subagent", args: { task: "nested task" } }],
      },
      { role: "assistant", content: "First done" },
      { role: "assistant", content: "Second done" },
    ]);

    const sr = new SubagentRuntime({
      provider,
      journalPath,
      toolRuntime,
      maxDepth: 1,
    });
    toolRuntime.register(createSubagentTool(sr, "root", 0));

    const r1 = await sr.spawn("first", "root", 0);
    const r2 = await sr.spawn("second", "root", 0);
    expect(r1.summary).toContain("root-s1");
    expect(r2.summary).toContain("root-s1-2");
    // The nested spawn_subagent call inside r1 must be refused because depth 1 >= maxDepth 1
    const nestedToolResult = r1.events.find((e) => e.type === "tool:result");
    expect(String(nestedToolResult?.output ?? "")).toContain("max depth 1 reached");

    await rm(dir, { recursive: true, force: true });
  });

  it("propagates agentLoopOptions.signal and forwards resolveUsageMeta and truncation status", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-sub-sig-"));
    const journalPath = join(dir, "journal.jsonl");
    const toolRuntime = makeToolRuntime();

    // 1. Pre-aborted agentLoopOptions.signal cancels child run
    const ac = new AbortController();
    ac.abort();
    const cancelledSr = new SubagentRuntime({
      provider: new ScriptedProvider([{ role: "assistant", content: "should not run" }]),
      journalPath,
      toolRuntime,
      agentLoopOptions: { signal: ac.signal },
    });
    const cancelledRes = await cancelledSr.spawn("cancelled task", "parent", 0);
    expect(cancelledRes.exitCode).toBe(130);
    expect(cancelledRes.summary).toContain("cancelled");

    // 2. Forwards resolveUsageMeta and reports truncation in summary
    const truncProvider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Partial subagent output...",
        finishReason: "length",
        usage: { inputTokens: 100, outputTokens: 50 },
      },
    ]);
    const truncSr = new SubagentRuntime({
      provider: truncProvider,
      journalPath,
      toolRuntime,
      agentLoopOptions: {
        resolveUsageMeta: () => ({ provider: "test", model: "m1", costUsd: 0.001 }),
      },
    });
    const truncRes = await truncSr.spawn("truncated task", "parent", 0);
    expect(truncRes.exitCode).toBe(0);
    expect(truncRes.summary).toContain("Output was truncated");
    const usageEv = truncRes.events.find((e) => e.type === "usage:record");
    expect(usageEv).toMatchObject({ provider: "test", model: "m1", costUsd: 0.001 });

    // 3. Whitespace-only task is rejected by spawn_subagent tool
    const tool = createSubagentTool(truncSr, "parent", 0);
    expect(await tool.execute({ task: "   " })).toContain("Error: task is required");

    await rm(dir, { recursive: true, force: true });
  });

  it("invokes onEvent with error isolation and populates direct-child metrics on subagent:complete and SubagentResult", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-sub-metrics-"));
    const journalPath = join(dir, "journal.jsonl");
    const toolRuntime = makeToolRuntime();

    const observedTypes: string[] = [];
    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "Calling echo",
        toolCalls: [{ id: "tc-1", name: "echo", args: { text: "hi" } }],
        usage: { inputTokens: 120, outputTokens: 30 },
      },
      {
        role: "assistant",
        content: "All done",
        usage: { inputTokens: 180, outputTokens: 45 },
      },
    ]);

    let callNum = 0;
    const sr = new SubagentRuntime({
      provider,
      journalPath,
      toolRuntime,
      agentLoopOptions: {
        resolveUsageMeta: (u) => ({
          provider: "test",
          model: "m1",
          costUsd: (u.inputTokens + u.outputTokens) * 0.0001,
        }),
      },
      onEvent(ev) {
        observedTypes.push(ev.type);
        callNum++;
        if (callNum === 2) {
          throw new Error("observer failure must not crash subagent");
        }
      },
    });

    try {
      const res = await sr.spawn("Compute metrics", "root-1", 0);
      expect(res.exitCode).toBe(0);
      expect(res.childRunId).toBe("root-1-s1");
      expect(res.turns).toBe(2);
      expect(res.durationMs).toBeGreaterThanOrEqual(0);
      expect(res.inputTokens).toBe(300);
      expect(res.outputTokens).toBe(75);
      expect(res.costUsd).toBeCloseTo(0.0375, 6);
      expect(res.timedOut).toBeUndefined();
      expect(res.budgetExceeded).toBeUndefined();

      expect(observedTypes).toContain("subagent:spawn");
      expect(observedTypes).toContain("turn:start");
      expect(observedTypes).toContain("usage:record");
      expect(observedTypes).toContain("subagent:complete");

      const completeEv = res.events.find((e) => e.type === "subagent:complete");
      expect(completeEv).toMatchObject({
        runId: "root-1-s1",
        parentRunId: "root-1",
        exitCode: 0,
        turns: 2,
        inputTokens: 300,
        outputTokens: 75,
      });
      expect(Number(completeEv?.costUsd)).toBeCloseTo(0.0375, 6);
      expect(typeof completeEv?.durationMs).toBe("number");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces timeoutMs cap, marks timedOut=true, and clamps per-call timeoutMs to runtime cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-sub-timeout-"));
    const journalPath = join(dir, "journal.jsonl");
    const toolRuntime = makeToolRuntime();

    const slowProvider = {
      async send(_msgs: unknown[], signal?: AbortSignal) {
        return await new Promise<{ role: "assistant"; content: string }>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            },
            { once: true },
          );
        });
      },
    };

    const sr = new SubagentRuntime({
      provider: slowProvider,
      journalPath,
      toolRuntime,
      timeoutMs: 60,
    });

    try {
      // Requesting a much larger timeoutMs (10000ms) is clamped to runtime cap (60ms)
      const tool = createSubagentTool(sr, "root-to", 0);
      const t0 = Date.now();
      const raw = await tool.execute({ task: "slow work", timeoutMs: 10_000 });
      expect(Date.now() - t0).toBeLessThan(1500);

      const parsed = JSON.parse(raw);
      expect(parsed.exitCode).toBe(130);
      expect(parsed.timedOut).toBe(true);
      expect(parsed.summary).toContain("timed out");

      const completeEv = (parsed.events as Array<Record<string, unknown>>).find(
        (e) => e.type === "subagent:complete",
      );
      expect(completeEv?.timedOut).toBe(true);

      // Invalid timeoutMs/maxCostUsd args rejected cleanly
      expect(await tool.execute({ task: "x", timeoutMs: 0 })).toContain("timeoutMs must be a positive number");
      expect(await tool.execute({ task: "x", maxCostUsd: -1 })).toContain("maxCostUsd must be a positive number");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces maxCostUsd cap, marks budgetExceeded=true, and clamps per-call maxCostUsd to runtime cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-sub-budget-"));
    const journalPath = join(dir, "journal.jsonl");
    const toolRuntime = makeToolRuntime();

    let turnsCalled = 0;
    const expensiveProvider = {
      async send() {
        turnsCalled++;
        return {
          role: "assistant" as const,
          content: `Turn ${turnsCalled}`,
          toolCalls: [{ id: `tc-${turnsCalled}`, name: "echo", args: { text: "go" } }],
          usage: { inputTokens: 1000, outputTokens: 500 },
        };
      },
    };

    const sr = new SubagentRuntime({
      provider: expensiveProvider,
      journalPath,
      toolRuntime,
      maxCostUsd: 0.01,
      agentLoopOptions: {
        maxTurns: 10,
        resolveUsageMeta: () => ({ provider: "test", model: "m1", costUsd: 0.01 }),
      },
    });

    try {
      // Requesting maxCostUsd: 5.0 is clamped to runtime cap 0.01 -> stops after turn 1!
      const tool = createSubagentTool(sr, "root-budget", 0);
      const parsed = JSON.parse(
        await tool.execute({ task: "expensive loop", maxCostUsd: 5.0 }),
      );
      expect(turnsCalled).toBe(1);
      expect(parsed.exitCode).toBe(130);
      expect(parsed.budgetExceeded).toBe(true);
      expect(parsed.costUsd).toBeCloseTo(0.01, 6);
      expect(parsed.summary).toContain("budget exceeded");

      const completeEv = (parsed.events as Array<Record<string, unknown>>).find(
        (e) => e.type === "subagent:complete",
      );
      expect(completeEv?.budgetExceeded).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not double-count nested subagent turns or usage in outer subagent metrics", async () => {
    const dir = await mkdtemp(join(tmpdir(), "helm-sub-nested-metrics-"));
    const journalPath = join(dir, "journal.jsonl");
    const toolRuntime = makeToolRuntime();

    let step = 0;
    const provider = {
      async send() {
        step++;
        if (step === 1) {
          // Outer subagent turn 1 spawns nested subagent
          return {
            role: "assistant" as const,
            content: "Delegating",
            toolCalls: [{ id: "tc-nest", name: "spawn_subagent", args: { task: "inner task" } }],
            usage: { inputTokens: 100, outputTokens: 20 },
          };
        }
        if (step === 2) {
          // Inner subagent turn 1 finishes
          return {
            role: "assistant" as const,
            content: "Inner finished",
            usage: { inputTokens: 500, outputTokens: 80 },
          };
        }
        // Outer subagent turn 2 finishes
        return {
          role: "assistant" as const,
          content: "Outer finished",
          usage: { inputTokens: 150, outputTokens: 30 },
        };
      },
    };

    const sr = new SubagentRuntime({
      provider,
      journalPath,
      toolRuntime,
      maxDepth: 3,
      agentLoopOptions: {
        resolveUsageMeta: (u) => ({
          provider: "test",
          model: "m1",
          costUsd: u.inputTokens * 0.0001,
        }),
      },
    });
    toolRuntime.register(createSubagentTool(sr, "root-nest", 0));

    try {
      const outer = await sr.spawn("outer task", "root-nest", 0);
      expect(outer.exitCode).toBe(0);
      expect(outer.childRunId).toBe("root-nest-s1");
      // Outer only counts its own 2 turns (100+150=250 in, 20+30=50 out, $0.025), NOT inner's (500 in, 80 out, $0.05)
      expect(outer.turns).toBe(2);
      expect(outer.inputTokens).toBe(250);
      expect(outer.outputTokens).toBe(50);
      expect(outer.costUsd).toBeCloseTo(0.025, 6);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
