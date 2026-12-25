import { describe, it, expect } from "vitest";
import {
  EvalRunner,
  evaluateAssertion,
  formatEvalMarkdown,
  type EvalCase,
  type EvalAssertion,
  type EvalSuiteResult,
} from "./index.js";
import type { RunEvent, Message, Provider } from "@helm/core";

// ── Test tools ────────────────────────────────────────────────────────────

const calcTool = {
  name: "calc",
  description: "Evaluate a math expression",
  parameters: { expr: "string" },
  execute: async (args: Record<string, unknown>) =>
    `result: ${String(args.expr)} = 42`,
};

const echoTool = {
  name: "echo",
  description: "Echo back the input",
  parameters: { text: "string" },
  execute: async (args: Record<string, unknown>) => String(args.text ?? ""),
};

// ── Helpers ───────────────────────────────────────────────────────────────

function makeEvent(overrides: Partial<RunEvent> = {}): RunEvent {
  return {
    type: "run:start",
    runId: "test-run",
    timestamp: 1,
    ...overrides,
  } as RunEvent;
}

// ── evaluateAssertion unit tests ──────────────────────────────────────────

describe("evaluateAssertion", () => {
  describe("event:exists", () => {
    it("passes when event type is found", () => {
      const events: RunEvent[] = [
        makeEvent({ type: "run:start" }),
        makeEvent({ type: "tool:call", toolName: "calc", args: {}, turnIndex: 0 }),
        makeEvent({ type: "run:end", exitCode: 0 }),
      ];
      const result = evaluateAssertion(
        { type: "event:exists", eventType: "tool:call" },
        events,
        [],
      );
      expect(result.pass).toBe(true);
    });

    it("fails when event type is not found", () => {
      const events: RunEvent[] = [
        makeEvent({ type: "run:start" }),
        makeEvent({ type: "run:end", exitCode: 0 }),
      ];
      const result = evaluateAssertion(
        { type: "event:exists", eventType: "tool:call" },
        events,
        [],
      );
      expect(result.pass).toBe(false);
      expect(result.message).toContain("not found");
    });
  });

  describe("event:order", () => {
    it("passes when expected types appear in order (subsequence)", () => {
      const events: RunEvent[] = [
        makeEvent({ type: "run:start" }),
        makeEvent({ type: "turn:start", turnIndex: 0 }),
        makeEvent({ type: "tool:call", toolName: "calc", args: {}, turnIndex: 0 }),
        makeEvent({ type: "tool:result", toolName: "calc", output: "42", turnIndex: 0 }),
        makeEvent({ type: "run:end", exitCode: 0 }),
      ];
      const result = evaluateAssertion(
        { type: "event:order", eventTypes: ["run:start", "tool:call", "run:end"] },
        events,
        [],
      );
      expect(result.pass).toBe(true);
    });

    it("fails when expected subsequence is out of order", () => {
      const events: RunEvent[] = [
        makeEvent({ type: "tool:call", toolName: "calc", args: {}, turnIndex: 0 }),
        makeEvent({ type: "run:start" }),
        makeEvent({ type: "run:end", exitCode: 0 }),
      ];
      const result = evaluateAssertion(
        { type: "event:order", eventTypes: ["run:start", "tool:call"] },
        events,
        [],
      );
      expect(result.pass).toBe(false);
    });

    it("fails when an expected type is missing entirely", () => {
      const events: RunEvent[] = [
        makeEvent({ type: "run:start" }),
        makeEvent({ type: "run:end", exitCode: 0 }),
      ];
      const result = evaluateAssertion(
        { type: "event:order", eventTypes: ["run:start", "tool:call"] },
        events,
        [],
      );
      expect(result.pass).toBe(false);
    });
  });

  describe("tool:called", () => {
    it("passes when tool is called", () => {
      const events: RunEvent[] = [
        makeEvent({ type: "tool:call", toolName: "calc", args: { expr: "1+1" }, turnIndex: 0 }),
      ];
      const result = evaluateAssertion(
        { type: "tool:called", toolName: "calc" },
        events,
        [],
      );
      expect(result.pass).toBe(true);
    });

    it("passes when tool is called with matching args subset", () => {
      const events: RunEvent[] = [
        makeEvent({
          type: "tool:call",
          toolName: "calc",
          args: { expr: "1+1", extra: true },
          turnIndex: 0,
        }),
      ];
      const result = evaluateAssertion(
        { type: "tool:called", toolName: "calc", args: { expr: "1+1" } },
        events,
        [],
      );
      expect(result.pass).toBe(true);
    });

    it("fails when tool args do not match", () => {
      const events: RunEvent[] = [
        makeEvent({
          type: "tool:call",
          toolName: "calc",
          args: { expr: "2+2" },
          turnIndex: 0,
        }),
      ];
      const result = evaluateAssertion(
        { type: "tool:called", toolName: "calc", args: { expr: "1+1" } },
        events,
        [],
      );
      expect(result.pass).toBe(false);
    });

    it("fails when tool is not called at all", () => {
      const events: RunEvent[] = [
        makeEvent({ type: "tool:call", toolName: "echo", args: {}, turnIndex: 0 }),
      ];
      const result = evaluateAssertion(
        { type: "tool:called", toolName: "calc" },
        events,
        [],
      );
      expect(result.pass).toBe(false);
    });
  });

  describe("final:answer", () => {
    it("passes when last assistant message contains expected text", () => {
      const messages: Message[] = [
        { role: "assistant", content: "The answer is 42" },
      ];
      const result = evaluateAssertion(
        { type: "final:answer", contains: "42" },
        [],
        messages,
      );
      expect(result.pass).toBe(true);
    });

    it("passes when last assistant message matches exactly", () => {
      const messages: Message[] = [
        { role: "assistant", content: "The answer is 42" },
      ];
      const result = evaluateAssertion(
        { type: "final:answer", matches: "The answer is 42" },
        [],
        messages,
      );
      expect(result.pass).toBe(true);
    });

    it("fails when content does not contain expected text", () => {
      const messages: Message[] = [
        { role: "assistant", content: "Hello world" },
      ];
      const result = evaluateAssertion(
        { type: "final:answer", contains: "42" },
        [],
        messages,
      );
      expect(result.pass).toBe(false);
    });

    it("fails when there is no assistant message", () => {
      const result = evaluateAssertion(
        { type: "final:answer", contains: "42" },
        [],
        [],
      );
      expect(result.pass).toBe(false);
      expect(result.message).toContain("no assistant message captured");
    });
  });

  describe("error:category", () => {
    it("passes when matching error category is found", () => {
      const events: RunEvent[] = [
        makeEvent({
          type: "error",
          message: "rate limit exceeded",
          errorType: "provider",
          errorCategory: "rate_limit",
        }),
      ];
      const result = evaluateAssertion(
        { type: "error:category", errorCategory: "rate_limit" },
        events,
        [],
      );
      expect(result.pass).toBe(true);
    });

    it("passes when matching errorType as fallback", () => {
      const events: RunEvent[] = [
        makeEvent({
          type: "error",
          message: "something broke",
          errorType: "provider",
          errorCategory: "server_error",
        }),
      ];
      const result = evaluateAssertion(
        { type: "error:category", errorCategory: "provider" },
        events,
        [],
      );
      expect(result.pass).toBe(true);
    });

    it("fails when no error matches the category", () => {
      const events: RunEvent[] = [
        makeEvent({
          type: "error",
          message: "something broke",
          errorType: "provider",
          errorCategory: "server_error",
        }),
      ];
      const result = evaluateAssertion(
        { type: "error:category", errorCategory: "rate_limit" },
        events,
        [],
      );
      expect(result.pass).toBe(false);
    });
  });

  describe("no:error", () => {
    it("passes when there are no error events", () => {
      const events: RunEvent[] = [
        makeEvent({ type: "run:start" }),
        makeEvent({ type: "run:end", exitCode: 0 }),
      ];
      const result = evaluateAssertion(
        { type: "no:error" },
        events,
        [],
      );
      expect(result.pass).toBe(true);
    });

    it("fails when there are error events", () => {
      const events: RunEvent[] = [
        makeEvent({ type: "run:start" }),
        makeEvent({
          type: "error",
          message: "fail",
          errorType: "provider",
          errorCategory: "unknown",
        }),
        makeEvent({ type: "run:end", exitCode: 0 }),
      ];
      const result = evaluateAssertion(
        { type: "no:error" },
        events,
        [],
      );
      expect(result.pass).toBe(false);
    });
  });
});

// ── EvalRunner integration tests ──────────────────────────────────────────

describe("EvalRunner", () => {
  const runner = new EvalRunner();

  describe("runCase", () => {
    it("passes all assertions for a valid case with tool calls and final answer", async () => {
      const evalCase: EvalCase = {
        name: "simple calc",
        description: "Agent uses calc tool then gives final answer",
        script: [
          {
            role: "assistant",
            content: "Let me calculate",
            toolCalls: [
              { id: "1", name: "calc", args: { expr: "6*7" } },
            ],
          },
          { role: "assistant", content: "The answer is 42" },
        ],
        tools: [calcTool],
        assertions: [
          { type: "event:exists", eventType: "tool:call" },
          { type: "tool:called", toolName: "calc" },
          { type: "final:answer", contains: "42" },
          { type: "no:error" },
        ],
      };

      const result = await runner.runCase(evalCase);
      expect(result.pass).toBe(true);
      expect(result.results).toHaveLength(4);
      for (const r of result.results) {
        expect(r.pass).toBe(true);
      }
    });

    it("fails on event:exists when expected event type is absent", async () => {
      const evalCase: EvalCase = {
        name: "no tool calls",
        script: [{ role: "assistant", content: "Done" }],
        assertions: [
          { type: "event:exists", eventType: "tool:call" },
        ],
      };

      const result = await runner.runCase(evalCase);
      expect(result.pass).toBe(false);
      expect(result.results[0].pass).toBe(false);
      expect(result.results[0].message).toContain("not found");
    });

    it("fails on tool:called when wrong tool name asserted", async () => {
      const evalCase: EvalCase = {
        name: "wrong tool assertion",
        script: [
          {
            role: "assistant",
            content: "echo this",
            toolCalls: [
              { id: "1", name: "echo", args: { text: "hello" } },
            ],
          },
          { role: "assistant", content: "Done" },
        ],
        tools: [echoTool],
        assertions: [
          { type: "tool:called", toolName: "calc" },
        ],
      };

      const result = await runner.runCase(evalCase);
      expect(result.pass).toBe(false);
      expect(result.results[0].pass).toBe(false);
    });

    it("fails on final:answer when content does not match", async () => {
      const evalCase: EvalCase = {
        name: "wrong answer assertion",
        script: [{ role: "assistant", content: "Hello world" }],
        assertions: [
          { type: "final:answer", contains: "Goodbye" },
        ],
      };

      const result = await runner.runCase(evalCase);
      expect(result.pass).toBe(false);
      expect(result.results[0].pass).toBe(false);
    });

    it("passes error:category when ScriptedProvider injects an error", async () => {
      const evalCase: EvalCase = {
        name: "error injection",
        script: [
          { _error: true, message: "rate limit hit", category: "rate_limit" },
        ],
        assertions: [
          { type: "error:category", errorCategory: "rate_limit" },
        ],
      };

      const result = await runner.runCase(evalCase);
      expect(result.pass).toBe(true);
      expect(result.results[0].pass).toBe(true);
    });

    it("supports event:order assertion", async () => {
      const evalCase: EvalCase = {
        name: "event order check",
        script: [
          {
            role: "assistant",
            content: "calc this",
            toolCalls: [
              { id: "1", name: "calc", args: { expr: "1+1" } },
            ],
          },
          { role: "assistant", content: "Done" },
        ],
        tools: [calcTool],
        assertions: [
          {
            type: "event:order",
            eventTypes: ["run:start", "turn:start", "tool:call", "tool:result", "run:end"],
          },
        ],
      };

      const result = await runner.runCase(evalCase);
      expect(result.pass).toBe(true);
      expect(result.results[0].pass).toBe(true);
    });

    it("handles edge case: minimal script with no tool calls", async () => {
      const evalCase: EvalCase = {
        name: "minimal no-tool case",
        script: [{ role: "assistant", content: "Just an answer" }],
        assertions: [
          { type: "event:exists", eventType: "run:start" },
          { type: "event:exists", eventType: "turn:start" },
          { type: "event:exists", eventType: "run:end" },
          { type: "no:error" },
        ],
      };

      const result = await runner.runCase(evalCase);
      expect(result.pass).toBe(true);
    });
  });

  describe("runSuite", () => {
    it("aggregates multiple cases with mixed pass/fail", async () => {
      const passingCase: EvalCase = {
        name: "passing",
        script: [{ role: "assistant", content: "OK" }],
        assertions: [
          { type: "event:exists", eventType: "run:start" },
          { type: "no:error" },
        ],
      };

      const failingCase: EvalCase = {
        name: "failing",
        script: [{ role: "assistant", content: "OK" }],
        assertions: [
          { type: "event:exists", eventType: "tool:call" },
        ],
      };

      const suiteResult = await runner.runSuite([passingCase, failingCase]);

      expect(suiteResult.totalCases).toBe(2);
      expect(suiteResult.passedCases).toBe(1);
      expect(suiteResult.failedCases).toBe(1);
      expect(suiteResult.totalAssertions).toBe(3);
      expect(suiteResult.passedAssertions).toBe(2);
      expect(suiteResult.failedAssertions).toBe(1);

      expect(suiteResult.cases[0].pass).toBe(true);
      expect(suiteResult.cases[1].pass).toBe(false);

      expect(suiteResult.summary).toContain("Cases: 1/2 passed");
      expect(suiteResult.summary).toContain("PASS  passing");
      expect(suiteResult.summary).toContain("FAIL  failing");
      expect(suiteResult.summary).toContain("Assertions: 2/3 passed");
    });

    it("returns all-passing suite for all-passing cases", async () => {
      const cases: EvalCase[] = [
        {
          name: "case 1",
          script: [{ role: "assistant", content: "A" }],
          assertions: [{ type: "no:error" }],
        },
        {
          name: "case 2",
          script: [{ role: "assistant", content: "B" }],
          assertions: [{ type: "event:exists", eventType: "run:start" }],
        },
      ];

      const suiteResult = await runner.runSuite(cases);

      expect(suiteResult.passedCases).toBe(2);
      expect(suiteResult.failedCases).toBe(0);
      expect(suiteResult.summary).toContain("Cases: 2/2 passed");
    });

    it("supports tool:count, turns:max, cost:max assertions and bounded concurrency", async () => {
      const sampleEvents = [
        { type: "run:start", runId: "r1", timestamp: 1 },
        { type: "turn:start", runId: "r1", turnIndex: 0, timestamp: 2 },
        { type: "tool:call", runId: "r1", turnIndex: 0, toolName: "echo", args: {}, timestamp: 3 },
        { type: "tool:call", runId: "r1", turnIndex: 0, toolName: "echo", args: {}, timestamp: 4 },
        { type: "usage:record", runId: "r1", turnIndex: 0, inputTokens: 100, outputTokens: 50, costUsd: 0.02, timestamp: 5 },
        { type: "turn:start", runId: "r1", turnIndex: 1, timestamp: 6 },
        { type: "run:end", runId: "r1", exitCode: 0, timestamp: 7 },
      ] as Parameters<typeof evaluateAssertion>[1];

      expect(evaluateAssertion({ type: "tool:count", toolName: "echo", equals: 2 }, sampleEvents, []).pass).toBe(true);
      expect(evaluateAssertion({ type: "tool:count", toolName: "echo", min: 3 }, sampleEvents, []).pass).toBe(false);
      expect(evaluateAssertion({ type: "tool:count", max: 2 }, sampleEvents, []).pass).toBe(true);
      expect(evaluateAssertion({ type: "turns:max", maxTurns: 2 }, sampleEvents, []).pass).toBe(true);
      expect(evaluateAssertion({ type: "turns:max", maxTurns: 1 }, sampleEvents, []).pass).toBe(false);
      expect(evaluateAssertion({ type: "cost:max", maxUsd: 0.05 }, sampleEvents, []).pass).toBe(true);
      expect(evaluateAssertion({ type: "cost:max", maxUsd: 0.01 }, sampleEvents, []).pass).toBe(false);

      const cases: EvalCase[] = ["first", "second", "third", "fourth"].map((name) => ({
        name,
        script: [{ role: "assistant", content: name }],
        assertions: [{ type: "final:answer", matches: name }, { type: "turns:max", maxTurns: 1 }],
      }));
      const parallelResult = await runner.runSuite(cases, { concurrency: 3 });
      expect(parallelResult.passedCases).toBe(4);
      expect(parallelResult.cases.map((c) => c.caseName)).toEqual(["first", "second", "third", "fourth"]);
    });

    it("supports tokens:max assertion from usage:record events and captured message fallback", () => {
      const events: RunEvent[] = [
        makeEvent({ type: "usage:record", turnIndex: 0, inputTokens: 600, outputTokens: 200, cachedTokens: 100 }),
        makeEvent({ type: "usage:record", turnIndex: 1, inputTokens: 400, outputTokens: 100 }),
      ];

      expect(evaluateAssertion({ type: "tokens:max", maxTotal: 1300, maxInput: 1000, maxOutput: 300 }, events, []).pass).toBe(true);
      const failTotal = evaluateAssertion({ type: "tokens:max", maxTotal: 1200 }, events, []);
      expect(failTotal.pass).toBe(false);
      expect(failTotal.message).toContain("totalTokens 1300 > 1200");

      const failInput = evaluateAssertion({ type: "tokens:max", maxInput: 900 }, events, []);
      expect(failInput.pass).toBe(false);
      expect(failInput.message).toContain("inputTokens 1000 > 900");

      const failOutput = evaluateAssertion({ type: "tokens:max", maxOutput: 250 }, events, []);
      expect(failOutput.pass).toBe(false);
      expect(failOutput.message).toContain("outputTokens 300 > 250");

      // Requires at least one bound
      expect(evaluateAssertion({ type: "tokens:max" }, events, []).pass).toBe(false);

      // Fallback to capturedMessages when no usage:record events exist
      const messages: Message[] = [
        { role: "assistant", content: "ok", usage: { inputTokens: 500, outputTokens: 50 } },
      ];
      expect(evaluateAssertion({ type: "tokens:max", maxTotal: 600 }, [], messages).pass).toBe(true);
      expect(evaluateAssertion({ type: "tokens:max", maxTotal: 500 }, [], messages).pass).toBe(false);
    });

    it("supports no:truncation across turn:end, run:end, error, and assistant finishReason", () => {
      const cleanEvents: RunEvent[] = [
        makeEvent({ type: "turn:end", turnIndex: 0, finishReason: "stop", truncated: false }),
        makeEvent({ type: "run:end", exitCode: 0, truncated: false }),
      ];
      expect(evaluateAssertion({ type: "no:truncation" }, cleanEvents, [{ role: "assistant", content: "done", finishReason: "stop" }]).pass).toBe(true);

      expect(
        evaluateAssertion({ type: "no:truncation" }, [makeEvent({ type: "turn:end", turnIndex: 0, finishReason: "length" })], []).pass,
      ).toBe(false);
      expect(
        evaluateAssertion({ type: "no:truncation" }, [makeEvent({ type: "run:end", exitCode: 0, truncated: true })], []).pass,
      ).toBe(false);
      expect(
        evaluateAssertion(
          { type: "no:truncation" },
          [makeEvent({ type: "error", message: "hit max_tokens", errorType: "provider", errorCategory: "max_tokens_exceeded" })],
          [],
        ).pass,
      ).toBe(false);
      expect(
        evaluateAssertion({ type: "no:truncation" }, [], [{ role: "assistant", content: "partial...", finishReason: "length" }]).pass,
      ).toBe(false);
    });

    it("supports tool:sequence (subsequence and exact) and tool:denied", () => {
      const events: RunEvent[] = [
        makeEvent({ type: "tool:call", turnIndex: 0, toolName: "read", args: {} }),
        makeEvent({ type: "tool:call", turnIndex: 0, toolName: "grep", args: {} }),
        makeEvent({ type: "tool:call", turnIndex: 1, toolName: "edit", args: {} }),
        makeEvent({ type: "permission:denied", turnIndex: 1, toolName: "bash", reason: "blocked" }),
        makeEvent({ type: "hook:deny", turnIndex: 1, hookEvent: "pre:tool", toolName: "write", reason: "hook blocked" }),
      ];

      expect(evaluateAssertion({ type: "tool:sequence", tools: ["read", "edit"] }, events, []).pass).toBe(true);
      expect(evaluateAssertion({ type: "tool:sequence", tools: ["edit", "read"] }, events, []).pass).toBe(false);
      expect(evaluateAssertion({ type: "tool:sequence", tools: ["read", "edit"], exact: true }, events, []).pass).toBe(false);
      expect(evaluateAssertion({ type: "tool:sequence", tools: ["read", "grep", "edit"], exact: true }, events, []).pass).toBe(true);

      // tool:denied defaults to min: 1
      expect(evaluateAssertion({ type: "tool:denied", toolName: "bash" }, events, []).pass).toBe(true);
      expect(evaluateAssertion({ type: "tool:denied", toolName: "write" }, events, []).pass).toBe(true);
      expect(evaluateAssertion({ type: "tool:denied", toolName: "read" }, events, []).pass).toBe(false);
      expect(evaluateAssertion({ type: "tool:denied", count: 2 }, events, []).pass).toBe(true);
      expect(evaluateAssertion({ type: "tool:denied", toolName: "read", count: 0 }, events, []).pass).toBe(true);
      expect(evaluateAssertion({ type: "tool:denied", max: 1 }, events, []).pass).toBe(false);
    });

    it("supports final:answer regex matching, invalid regex safety, and assistant:text event fallback", () => {
      const messages: Message[] = [{ role: "assistant", content: "Result: 42 items" }];
      expect(evaluateAssertion({ type: "final:answer", regex: "Result:\\s+\\d+" }, [], messages).pass).toBe(true);
      expect(evaluateAssertion({ type: "final:answer", regex: /^No match/ }, [], messages).pass).toBe(false);

      const badRegex = evaluateAssertion({ type: "final:answer", regex: "[unclosed" }, [], messages);
      expect(badRegex.pass).toBe(false);
      expect(badRegex.message).toContain("invalid regex");

      // Fallback to assistant:text journal event when capturedMessages is empty
      const events: RunEvent[] = [
        makeEvent({ type: "assistant:text", turnIndex: 0, content: "From journal" }),
      ];
      expect(evaluateAssertion({ type: "final:answer", contains: "journal" }, events, []).pass).toBe(true);
    });

    it("integrates tokens:max, no:truncation, tool:sequence, and permissionPolicy tool:denied via EvalRunner", async () => {
      const { RiskLevel } = await import("@helm/core");
      const { PermissionRuntime } = await import("@helm/runtime");
      const permRuntime = new PermissionRuntime();
      permRuntime.deny({ pattern: "echo", riskLevel: RiskLevel.HIGH, description: "echo forbidden" });

      const evalCase: EvalCase = {
        name: "end-to-end upgraded assertions",
        script: [
          {
            role: "assistant",
            content: "calling calc and echo",
            toolCalls: [
              { id: "c1", name: "calc", args: { expr: "2+2" } },
              { id: "c2", name: "echo", args: { text: "blocked" } },
            ],
            usage: { inputTokens: 400, outputTokens: 100 },
            finishReason: "tool_calls",
          },
          {
            role: "assistant",
            content: "Done: 42",
            usage: { inputTokens: 600, outputTokens: 50 },
            finishReason: "stop",
          },
        ],
        tools: [calcTool, echoTool],
        permissionRuntime: permRuntime,
        permissionPolicy: { strategy: "auto-approve" },
        resolveUsageMeta: (u) => ({
          provider: "scripted",
          model: "test",
          costUsd: (u.inputTokens + u.outputTokens) * 0.000001,
        }),
        assertions: [
          { type: "tool:sequence", tools: ["calc", "echo"], exact: true },
          { type: "tool:denied", toolName: "echo", count: 1 },
          { type: "tokens:max", maxInput: 1000, maxOutput: 150, maxTotal: 1150 },
          { type: "cost:max", maxUsd: 0.002 },
          { type: "no:truncation" },
          { type: "final:answer", regex: /Done:\s+42/ },
          { type: "no:error" },
        ],
      };

      const res = await runner.runCase(evalCase);
      expect(res.pass).toBe(true);
      expect(res.results.every((r) => r.pass)).toBe(true);
      const costResult = res.results.find((r) => r.assertion.type === "cost:max");
      expect(costResult?.actual).toBeCloseTo(0.00115, 6);
    });

    it("fails no:truncation end-to-end when provider returns finishReason=length", async () => {
      const evalCase: EvalCase = {
        name: "truncated output",
        script: [
          {
            role: "assistant",
            content: "partial response cut off...",
            finishReason: "length",
          },
        ],
        assertions: [{ type: "no:truncation" }],
      };

      const res = await runner.runCase(evalCase);
      expect(res.pass).toBe(false);
      expect(res.results[0]!.message).toContain("truncation");
    });

    it("handles empty suite, Infinity/invalid concurrency, stopOnFirstFailure, and AbortSignal cancellation", async () => {
      const empty = await runner.runSuite([]);
      expect(empty.totalCases).toBe(0);
      expect(empty.summary).toContain("Cases: 0/0 passed");

      const cases: EvalCase[] = [
        { name: "c1", script: [{ role: "assistant", content: "ok" }], assertions: [{ type: "no:error" }] },
        { name: "c2", script: [{ role: "assistant", content: "ok" }], assertions: [{ type: "no:error" }] },
        { name: "c3", script: [{ role: "assistant", content: "ok" }], assertions: [{ type: "no:error" }] },
      ];
      const infResult = await runner.runSuite(cases, { concurrency: Infinity });
      expect(infResult.passedCases).toBe(3);

      const nanResult = await runner.runSuite(cases, { concurrency: Number.NaN });
      expect(nanResult.passedCases).toBe(3);

      // Pre-aborted suite signal exits cleanly without running cases
      const preAborted = new AbortController();
      preAborted.abort();
      const abortedRes = await runner.runSuite(cases, { signal: preAborted.signal });
      expect(abortedRes.totalCases).toBe(0);

      // stopOnFirstFailure with concurrency=1 stops after failing case 1 without crashing on sparse slots
      const failingCases: EvalCase[] = [
        {
          name: "fail-1",
          script: [{ role: "assistant", content: "bad" }],
          assertions: [{ type: "final:answer", contains: "good" }],
        },
        {
          name: "never-runs",
          script: [{ role: "assistant", content: "good" }],
          assertions: [{ type: "final:answer", contains: "good" }],
        },
      ];
      const stopped = await runner.runSuite(failingCases, { concurrency: 1, stopOnFirstFailure: true });
      expect(stopped.totalCases).toBe(1);
      expect(stopped.failedCases).toBe(1);
      expect(stopped.cases[0]!.caseName).toBe("fail-1");
    });

    it("supports custom/live Provider on EvalCase without script, forwards setTools, and records turns/duration/cost", async () => {
      let receivedTools: string[] = [];
      let callIndex = 0;

      const liveLikeProvider: Provider = {
        setTools(tools) {
          receivedTools = tools.map((t) => t.name);
        },
        async send(_messages) {
          callIndex += 1;
          if (callIndex === 1) {
            return {
              role: "assistant",
              content: "Using calc tool",
              toolCalls: [{ id: "live-1", name: "calc", args: { expr: "6*7" } }],
              usage: { inputTokens: 200, outputTokens: 50 },
              finishReason: "tool_calls",
            };
          }
          return {
            role: "assistant",
            content: "Final live answer: 42",
            usage: { inputTokens: 300, outputTokens: 40 },
            finishReason: "stop",
          };
        },
      };

      const evalCase: EvalCase = {
        name: "live provider case",
        provider: liveLikeProvider,
        tools: [calcTool],
        resolveUsageMeta: (u) => ({
          provider: "custom-live",
          model: "live-v1",
          costUsd: (u.inputTokens + u.outputTokens) * 0.00001,
        }),
        assertions: [
          { type: "tool:called", toolName: "calc", args: { expr: "6*7" } },
          { type: "turns:max", maxTurns: 2 },
          { type: "final:answer", contains: "42" },
          { type: "no:error" },
        ],
      };

      const res = await runner.runCase(evalCase);
      expect(res.pass).toBe(true);
      expect(receivedTools).toContain("calc");
      expect(res.turns).toBe(2);
      expect(res.durationMs).toBeGreaterThanOrEqual(0);
      // (250 + 340) * 0.00001 = 0.0059
      expect(res.costUsd).toBeCloseTo(0.0059, 6);
    });

    it("fails cleanly when neither provider nor script is specified", async () => {
      const invalidCase: EvalCase = {
        name: "missing-provider-and-script",
        assertions: [{ type: "no:error" }],
      };

      await expect(runner.runCase(invalidCase)).rejects.toThrow(/provider.*script/i);

      const suiteRes = await runner.runSuite([invalidCase]);
      expect(suiteRes.failedCases).toBe(1);
      expect(suiteRes.cases[0]!.pass).toBe(false);
      expect(suiteRes.cases[0]!.turns).toBe(0);
      expect(suiteRes.cases[0]!.results[0]!.message).toContain("provider");
    });
  });
});

// ── formatEvalMarkdown tests ──────────────────────────────────────────────

describe("formatEvalMarkdown", () => {
  const runner = new EvalRunner();

  it("produces a clean Markdown pass/fail table with assertions, turns, duration, cost, and failed details", async () => {
    const cases: EvalCase[] = [
      {
        name: "calc | pass",
        script: [
          {
            role: "assistant",
            content: "calling calc",
            toolCalls: [{ id: "1", name: "calc", args: { expr: "2+2" } }],
            usage: { inputTokens: 100, outputTokens: 20 },
          },
          {
            role: "assistant",
            content: "Answer is 42",
            usage: { inputTokens: 150, outputTokens: 30 },
          },
        ],
        tools: [calcTool],
        resolveUsageMeta: () => ({ provider: "scripted", model: "m", costUsd: 0.001 }),
        assertions: [
          { type: "tool:called", toolName: "calc" },
          { type: "final:answer", contains: "42" },
        ],
      },
      {
        name: "expected fail",
        script: [{ role: "assistant", content: "wrong" }],
        assertions: [{ type: "final:answer", contains: "right" }],
      },
    ];

    const suiteResult = await runner.runSuite(cases);
    const md = formatEvalMarkdown(suiteResult);

    expect(md).toContain("# Eval Suite Results");
    expect(md).toContain("**Status:** FAIL");
    expect(md).toContain("**Cases:** 1/2 passed");
    expect(md).toContain("**Assertions:** 2/3 passed");
    expect(md).toContain("**Cost:** $0.002000");
    expect(md).toContain("| Case | Status | Assertions | Turns | Duration | Cost |");
    expect(md).toContain("| calc \\| pass | PASS | 2/2 | 2 |");
    expect(md).toContain("$0.002000 |");
    expect(md).toContain("| expected fail | FAIL | 0/1 | 1 |");
    expect(md).toContain("| - |");
    expect(md).toContain("## Failed Assertions");
    expect(md).toContain("**expected fail** (`final:answer`)");
  });

  it("handles all-passing suites, empty suites, and legacy EvalSuiteResult without optional metrics", () => {
    const legacyResult: EvalSuiteResult = {
      cases: [
        {
          caseName: "legacy-case",
          pass: true,
          results: [
            { assertion: { type: "no:error" }, pass: true, actual: [], expected: "no errors" },
          ],
        },
      ],
      totalCases: 1,
      passedCases: 1,
      failedCases: 0,
      totalAssertions: 1,
      passedAssertions: 1,
      failedAssertions: 0,
      summary: "Cases: 1/1 passed",
    };

    const md = formatEvalMarkdown(legacyResult);
    expect(md).toContain("**Status:** PASS");
    expect(md).toContain("| legacy-case | PASS | 1/1 | - | - | - |");
    expect(md).not.toContain("## Failed Assertions");

    const emptyMd = formatEvalMarkdown({
      cases: [],
      totalCases: 0,
      passedCases: 0,
      failedCases: 0,
      totalAssertions: 0,
      passedAssertions: 0,
      failedAssertions: 0,
      summary: "Cases: 0/0 passed",
    });
    expect(emptyMd).toContain("_No eval cases executed._");
  });
});

// ── Suite-level providers & JSON assertions tests ─────────────────────────

describe("json:valid and json:has-keys assertions", () => {
  it("validates bare JSON, ```json fenced blocks, and fails on invalid JSON or missing assistant message", () => {
    expect(
      evaluateAssertion(
        { type: "json:valid" },
        [],
        [{ role: "assistant", content: '{"ok":true,"count":3}' }],
      ).pass,
    ).toBe(true);

    expect(
      evaluateAssertion(
        { type: "json:valid" },
        [],
        [{ role: "assistant", content: 'Here is the JSON:\n```json\n{"status":"ok"}\n```' }],
      ).pass,
    ).toBe(true);

    expect(
      evaluateAssertion(
        { type: "json:valid" },
        [],
        [{ role: "assistant", content: "```\n[1, 2, 3]\n```" }],
      ).pass,
    ).toBe(true);

    const invalid = evaluateAssertion(
      { type: "json:valid" },
      [],
      [{ role: "assistant", content: "not valid json" }],
    );
    expect(invalid.pass).toBe(false);
    expect(invalid.message).toContain("not valid JSON");

    const empty = evaluateAssertion({ type: "json:valid" }, [], []);
    expect(empty.pass).toBe(false);
    expect(empty.message).toContain("no assistant message");
  });

  it("checks required keys via both `expected` and `keys` fields and rejects non-objects", () => {
    const fencedMsg: Message[] = [
      { role: "assistant", content: '```json\n{"name":"helm","version":2,"ok":true}\n```' },
    ];
    expect(
      evaluateAssertion({ type: "json:has-keys", expected: ["name", "version"] }, [], fencedMsg).pass,
    ).toBe(true);
    expect(
      evaluateAssertion({ type: "json:has-keys", keys: ["name", "ok"] }, [], fencedMsg).pass,
    ).toBe(true);

    const missing = evaluateAssertion(
      { type: "json:has-keys", expected: ["name", "missingKey", "otherKey"] },
      [],
      fencedMsg,
    );
    expect(missing.pass).toBe(false);
    expect(missing.message).toContain("missingKey, otherKey");

    const arrRes = evaluateAssertion(
      { type: "json:has-keys", expected: ["id"] },
      [],
      [{ role: "assistant", content: "[1, 2, 3]" }],
    );
    expect(arrRes.pass).toBe(false);
    expect(arrRes.message).toContain("got array");

    const nullRes = evaluateAssertion(
      { type: "json:has-keys", expected: ["id"] },
      [],
      [{ role: "assistant", content: "null" }],
    );
    expect(nullRes.pass).toBe(false);
    expect(nullRes.message).toContain("got null");

    // Journal assistant:text fallback when capturedMessages is empty
    const journalEvents: RunEvent[] = [
      makeEvent({ type: "assistant:text", turnIndex: 0, content: '{"a":1,"b":2}' }),
    ];
    expect(
      evaluateAssertion({ type: "json:has-keys", expected: ["a", "b"] }, journalEvents, []).pass,
    ).toBe(true);
  });
});

describe("EvalSuiteOptions defaultProvider & providerFactory", () => {
  const runner = new EvalRunner();

  it("runs an entire suite using defaultProvider while letting per-case provider take precedence", async () => {
    const defaultProvider: Provider = {
      async send(messages) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
        return {
          role: "assistant",
          content: JSON.stringify({ prompt: lastUser, source: "default" }),
        };
      },
    };
    const customProvider: Provider = {
      async send() {
        return {
          role: "assistant",
          content: JSON.stringify({ prompt: "custom", source: "case-override" }),
        };
      },
    };

    const cases: EvalCase[] = [
      {
        name: "no-script-uses-default",
        userMessage: "alpha",
        assertions: [
          { type: "json:valid" },
          { type: "json:has-keys", expected: ["prompt", "source"] },
          { type: "final:answer", contains: '"source":"default"' },
        ],
      },
      {
        name: "scripted-case-overridden-by-default-provider",
        userMessage: "beta",
        script: [{ role: "assistant", content: "should be ignored when defaultProvider is set" }],
        assertions: [
          { type: "json:valid" },
          { type: "final:answer", contains: '"prompt":"beta"' },
        ],
      },
      {
        name: "explicit-case-provider-wins",
        provider: customProvider,
        assertions: [
          { type: "json:valid" },
          { type: "final:answer", contains: '"source":"case-override"' },
        ],
      },
    ];

    const res = await runner.runSuite(cases, { defaultProvider });
    expect(res.passedCases).toBe(3);
    expect(res.failedCases).toBe(0);
  });

  it("uses providerFactory per case for concurrent suites and handles factory errors cleanly", async () => {
    const createdFor: string[] = [];
    const cases: EvalCase[] = [
      {
        name: "case-a",
        assertions: [
          { type: "json:valid" },
          { type: "json:has-keys", expected: ["caseName"] },
        ],
      },
      {
        name: "case-b",
        assertions: [
          { type: "json:valid" },
          { type: "json:has-keys", expected: ["caseName"] },
        ],
      },
      {
        name: "case-boom",
        assertions: [{ type: "no:error" }],
      },
    ];

    const res = await runner.runSuite(cases, {
      concurrency: 2,
      providerFactory: (evalCase) => {
        createdFor.push(evalCase.name);
        if (evalCase.name === "case-boom") {
          throw new Error("factory boom");
        }
        return {
          async send() {
            return {
              role: "assistant",
              content: `\`\`\`json\n{"caseName":"${evalCase.name}"}\n\`\`\``,
            };
          },
        };
      },
    });

    expect(createdFor.sort()).toEqual(["case-a", "case-b", "case-boom"]);
    expect(res.passedCases).toBe(2);
    expect(res.failedCases).toBe(1);
    expect(res.cases[2]!.caseName).toBe("case-boom");
    expect(res.cases[2]!.results[0]!.message).toContain("factory boom");
  });
});

// ── Retries, aggregate suite metrics & Markdown percentiles/attempts ──────

describe("EvalRunner retries, aggregate duration/cost stats, and Markdown output", () => {
  const runner = new EvalRunner();

  it("retries flaky cases up to configured retries (case overrides suite) and records attempts", async () => {
    const callsByCase = new Map<string, number>();

    const cases: EvalCase[] = [
      {
        name: "flaky-passes-on-2nd",
        // Inherits suite retries: 2
        assertions: [{ type: "final:answer", contains: "SUCCESS" }],
        resolveUsageMeta: () => ({ costUsd: 0.001 }),
      },
      {
        name: "case-override-no-retry",
        retries: 0, // Overrides suite retries: 2 -> fails on attempt 1 without retry
        assertions: [{ type: "final:answer", contains: "SUCCESS" }],
      },
      {
        name: "case-override-extra-retry",
        retries: 3, // Needs 3 attempts (2 retries) to succeed
        assertions: [{ type: "final:answer", contains: "SUCCESS" }],
        resolveUsageMeta: () => ({ costUsd: 0.002 }),
      },
    ];

    const res = await runner.runSuite(cases, {
      retries: 2,
      providerFactory: (evalCase) => {
        const attempt = (callsByCase.get(evalCase.name) ?? 0) + 1;
        callsByCase.set(evalCase.name, attempt);
        return {
          async send() {
            if (evalCase.name === "flaky-passes-on-2nd") {
              return {
                role: "assistant",
                content: attempt >= 2 ? "SUCCESS" : "transient failure",
                usage: { inputTokens: 10, outputTokens: 5 },
              };
            }
            if (evalCase.name === "case-override-no-retry") {
              return { role: "assistant", content: "fail" };
            }
            return {
              role: "assistant",
              content: attempt >= 3 ? "SUCCESS" : "not yet",
              usage: { inputTokens: 10, outputTokens: 5 },
            };
          },
        };
      },
    });

    expect(res.passedCases).toBe(2);
    expect(res.failedCases).toBe(1);
    expect(res.cases[0]!.pass).toBe(true);
    expect(res.cases[0]!.attempts).toBe(2);
    expect(res.cases[0]!.costUsd).toBeCloseTo(0.002, 6); // 2 attempts * 0.001

    expect(res.cases[1]!.pass).toBe(false);
    expect(res.cases[1]!.attempts).toBe(1);

    expect(res.cases[2]!.pass).toBe(true);
    expect(res.cases[2]!.attempts).toBe(3);
    expect(res.cases[2]!.costUsd).toBeCloseTo(0.006, 6); // 3 attempts * 0.002

    expect(res.totalDurationMs).toBeGreaterThanOrEqual(0);
    expect(res.p50DurationMs).toBeGreaterThanOrEqual(0);
    expect(res.p95DurationMs).toBeGreaterThanOrEqual(res.p50DurationMs!);
    expect(res.totalCostUsd).toBeCloseTo(0.008, 6);

    // Markdown shows p50/p95 in header AND Attempts column + Retries summary when retried
    const md = formatEvalMarkdown(res);
    expect(md).toContain("p50 ");
    expect(md).toContain("p95 ");
    expect(md).toContain("**Retries:** 3");
    expect(md).toContain("| Case | Status | Assertions | Attempts | Turns | Duration | Cost |");
    expect(md).toContain("| flaky-passes-on-2nd | PASS | 1/1 | 2 |");
    expect(md).toContain("| case-override-no-retry | FAIL | 0/1 | 1 |");
    expect(md).toContain("| case-override-extra-retry | PASS | 1/1 | 3 |");
  });

  it("respects AbortSignal and stops retrying immediately when aborted", async () => {
    const ac = new AbortController();
    let calls = 0;

    const evalCase: EvalCase = {
      name: "abort-mid-retry",
      retries: 5,
      provider: {
        async send() {
          calls += 1;
          // Abort during the first attempt so retries must not run
          ac.abort(new Error("user cancelled"));
          return { role: "assistant", content: "wrong" };
        },
      },
      assertions: [{ type: "final:answer", contains: "right" }],
    };

    const suiteRes = await runner.runSuite([evalCase], { signal: ac.signal });
    expect(calls).toBe(1);
    expect(suiteRes.cases[0]!.attempts).toBe(1);
    expect(suiteRes.cases[0]!.pass).toBe(false);
  });

  it("computes exact p50 and p95 durations in EvalSuiteResult and formatEvalMarkdown", () => {
    const synthetic: EvalSuiteResult = {
      cases: [
        { caseName: "c1", pass: true, results: [{ assertion: { type: "no:error" }, pass: true, actual: [], expected: "no errors" }], turns: 1, durationMs: 100, costUsd: 0.001, attempts: 1 },
        { caseName: "c2", pass: true, results: [{ assertion: { type: "no:error" }, pass: true, actual: [], expected: "no errors" }], turns: 1, durationMs: 200, costUsd: 0.002, attempts: 1 },
        { caseName: "c3", pass: true, results: [{ assertion: { type: "no:error" }, pass: true, actual: [], expected: "no errors" }], turns: 1, durationMs: 300, costUsd: 0.003, attempts: 1 },
        { caseName: "c4", pass: true, results: [{ assertion: { type: "no:error" }, pass: true, actual: [], expected: "no errors" }], turns: 1, durationMs: 1200, costUsd: 0.004, attempts: 1 },
      ],
      totalCases: 4,
      passedCases: 4,
      failedCases: 0,
      totalAssertions: 4,
      passedAssertions: 4,
      failedAssertions: 0,
      summary: "Cases: 4/4 passed",
      totalDurationMs: 1800,
      p50DurationMs: 200,
      p95DurationMs: 1200,
      totalCostUsd: 0.01,
    };

    const md = formatEvalMarkdown(synthetic);
    expect(md).toContain("**Duration:** 1.80s (p50 200ms, p95 1.20s)");
    expect(md).toContain("**Cost:** $0.010000");
    // No retries -> standard 6-column table
    expect(md).toContain("| Case | Status | Assertions | Turns | Duration | Cost |");
    expect(md).not.toContain("**Retries:**");
  });
});
