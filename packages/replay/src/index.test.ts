import { describe, it, expect } from "vitest";
import {
  readJournal,
  replayEvents,
  computeStats,
  computeToolMetrics,
  formatMarkdownReport,
  formatHtmlReport,
  compareRuns,
  formatComparisonMarkdown,
  ReadError,
  type ReadResult,
  type RunSummary,
  type ToolLatencyStats,
  type RunComparison,
} from "./index.js";
import { JsonlJournal, type RunEvent } from "@helm/core";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// ── Helpers ───────────────────────────────────────────────────────────────

function makeJournalFile(events: RunEvent[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-replay-test-"));
  const filePath = path.join(dir, "journal.jsonl");
  const lines = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
  fs.writeFileSync(filePath, lines, "utf-8");
  return filePath;
}

const baseTime = 1700000000000;

// ── readJournal tests ─────────────────────────────────────────────────────

describe("readJournal", () => {
  it("reads a valid journal file and returns RunEvent[]", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "r1", timestamp: baseTime },
      { type: "turn:start", runId: "r1", turnIndex: 0, timestamp: baseTime + 1 },
      { type: "run:end", runId: "r1", timestamp: baseTime + 2, exitCode: 0 },
    ];
    const filePath = makeJournalFile(events);

    const result = readJournal(filePath);
    expect(result.events).toHaveLength(3);
    expect(result.warnings).toHaveLength(0);
    expect(result.events[0].type).toBe("run:start");
    expect(result.events[1].type).toBe("turn:start");
    expect(result.events[2].type).toBe("run:end");

    fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
  });

  it("returns empty array for empty file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-replay-test-"));
    const filePath = path.join(dir, "empty.jsonl");
    fs.writeFileSync(filePath, "", "utf-8");

    const result = readJournal(filePath);
    expect(result.events).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("returns empty array for whitespace-only file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-replay-test-"));
    const filePath = path.join(dir, "blank.jsonl");
    fs.writeFileSync(filePath, "  \n  \n", "utf-8");

    const result = readJournal(filePath);
    expect(result.events).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("handles malformed JSON with line number in warning", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-replay-test-"));
    const filePath = path.join(dir, "bad.jsonl");
    fs.writeFileSync(
      filePath,
      '{"type":"run:start","runId":"r1","timestamp":1}\nthis is not json\n',
      "utf-8",
    );

    const result = readJournal(filePath);
    expect(result.events).toHaveLength(1);
    expect(result.events[0].type).toBe("run:start");
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0].line).toBe(2);
    expect(result.warnings[0].message).toContain("Malformed JSON");

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("warns on unknown event type but still includes it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-replay-test-"));
    const filePath = path.join(dir, "unknown.jsonl");
    fs.writeFileSync(
      filePath,
      '{"type":"unknown:event","timestamp":1}\n',
      "utf-8",
    );

    const result = readJournal(filePath);
    // Event is included despite unknown type
    expect(result.events).toHaveLength(1);
    expect(result.events[0].type).toBe("unknown:event");
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0].message).toContain("Unknown event type");

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("warns on missing required fields", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-replay-test-"));
    const filePath = path.join(dir, "badfields.jsonl");
    fs.writeFileSync(filePath, '{"foo":"bar"}\n', "utf-8");

    const result = readJournal(filePath);
    expect(result.events).toHaveLength(0);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0].message).toContain("missing required fields");

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("handles null value gracefully", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-replay-test-"));
    const filePath = path.join(dir, "null.jsonl");
    fs.writeFileSync(filePath, "null\n", "utf-8");

    const result = readJournal(filePath);
    expect(result.events).toHaveLength(0);
    expect(result.warnings).toHaveLength(1);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("throws ReadError for non-existent file", () => {
    expect(() => readJournal("/tmp/helm-nonexistent-file-12345.jsonl")).toThrow(
      ReadError,
    );
    try {
      readJournal("/tmp/helm-nonexistent-file-12345.jsonl");
    } catch (err) {
      expect(err).toBeInstanceOf(ReadError);
      expect((err as ReadError).filePath).toContain("nonexistent");
    }
  });

  it("round-trips correctly with JsonlJournal", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-replay-test-"));
    const filePath = path.join(dir, "roundtrip.jsonl");

    const events: RunEvent[] = [
      { type: "run:start", runId: "rt", timestamp: 1000 },
      { type: "turn:start", runId: "rt", turnIndex: 0, timestamp: 1001 },
      {
        type: "tool:call",
        runId: "rt",
        turnIndex: 0,
        toolName: "calc",
        args: { expr: "1+1" },
        timestamp: 1002,
      },
      {
        type: "tool:result",
        runId: "rt",
        turnIndex: 0,
        toolName: "calc",
        output: "2",
        timestamp: 1003,
      },
      { type: "run:end", runId: "rt", timestamp: 1004, exitCode: 0 },
    ];

    const journal = new JsonlJournal(filePath);
    await journal.open();
    for (const e of events) {
      await journal.append(e);
    }
    await journal.close();

    const result = readJournal(filePath);
    expect(result.events).toHaveLength(5);
    expect(result.events[0]).toEqual(events[0]);
    expect(result.events[1]).toEqual(events[1]);
    expect(result.events[2]).toEqual(events[2]);
    expect(result.events[3]).toEqual(events[3]);
    expect(result.events[4]).toEqual(events[4]);
    expect(result.warnings).toHaveLength(0);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("skips blank lines between events", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-replay-test-"));
    const filePath = path.join(dir, "withblanks.jsonl");
    fs.writeFileSync(
      filePath,
      '{"type":"run:start","runId":"r1","timestamp":1}\n\n{"type":"run:end","runId":"r1","timestamp":2,"exitCode":0}\n',
      "utf-8",
    );

    const result = readJournal(filePath);
    expect(result.events).toHaveLength(2);
    expect(result.warnings).toHaveLength(0);

    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ── replayEvents tests ────────────────────────────────────────────────────

describe("replayEvents", () => {
  it("calls observer for each event in order with index", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "r1", timestamp: 1 },
      { type: "run:end", runId: "r1", timestamp: 2, exitCode: 0 },
    ];

    const observed: Array<{ event: RunEvent; index: number }> = [];
    replayEvents(events, (event, index) => {
      observed.push({ event, index });
    });

    expect(observed).toHaveLength(2);
    expect(observed[0].index).toBe(0);
    expect(observed[0].event.type).toBe("run:start");
    expect(observed[1].index).toBe(1);
    expect(observed[1].event.type).toBe("run:end");
  });

  it("does not throw when observer is undefined", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "r1", timestamp: 1 },
    ];

    expect(() => replayEvents(events)).not.toThrow();
    expect(() => replayEvents(events, undefined)).not.toThrow();
  });

  it("handles empty events array", () => {
    const observed: RunEvent[] = [];
    replayEvents([], (event) => observed.push(event));
    expect(observed).toHaveLength(0);
  });
});

// ── computeStats tests ─────────────────────────────────────────────────────

describe("computeStats", () => {
  it("computes event counts by type", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "s1", timestamp: 1 },
      { type: "turn:start", runId: "s1", turnIndex: 0, timestamp: 2 },
      { type: "turn:start", runId: "s1", turnIndex: 1, timestamp: 3 },
      { type: "run:end", runId: "s1", timestamp: 4, exitCode: 0 },
    ];

    const stats = computeStats(events);
    expect(stats.eventCounts["run:start"]).toBe(1);
    expect(stats.eventCounts["turn:start"]).toBe(2);
    expect(stats.eventCounts["run:end"]).toBe(1);
    expect(stats.turnCount).toBe(2);
  });

  it("computes turn count correctly", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "s1", timestamp: 1 },
      { type: "turn:start", runId: "s1", turnIndex: 0, timestamp: 2 },
      { type: "turn:start", runId: "s1", turnIndex: 1, timestamp: 3 },
      { type: "turn:start", runId: "s1", turnIndex: 2, timestamp: 4 },
      { type: "run:end", runId: "s1", timestamp: 5, exitCode: 0 },
    ];

    const stats = computeStats(events);
    expect(stats.turnCount).toBe(3);
  });

  it("computes tool call counts", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "s1", timestamp: 1 },
      {
        type: "tool:call",
        runId: "s1",
        turnIndex: 0,
        toolName: "calc",
        args: {},
        timestamp: 2,
      },
      {
        type: "tool:call",
        runId: "s1",
        turnIndex: 0,
        toolName: "echo",
        args: {},
        timestamp: 3,
      },
      {
        type: "tool:call",
        runId: "s1",
        turnIndex: 1,
        toolName: "calc",
        args: {},
        timestamp: 4,
      },
      { type: "run:end", runId: "s1", timestamp: 5, exitCode: 0 },
    ];

    const stats = computeStats(events);
    expect(stats.toolCallCounts["calc"]).toBe(2);
    expect(stats.toolCallCounts["echo"]).toBe(1);
  });

  it("computes error counts and categories", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "s1", timestamp: 1 },
      {
        type: "error",
        runId: "s1",
        message: "rate limit",
        errorType: "provider",
        errorCategory: "rate_limit",
        timestamp: 2,
      },
      {
        type: "error",
        runId: "s1",
        message: "timeout",
        errorType: "provider",
        errorCategory: "timeout",
        timestamp: 3,
      },
      {
        type: "error",
        runId: "s1",
        message: "rate limit again",
        errorType: "provider",
        errorCategory: "rate_limit",
        timestamp: 4,
      },
      { type: "run:end", runId: "s1", timestamp: 5, exitCode: 0 },
    ];

    const stats = computeStats(events);
    expect(stats.errorCount).toBe(3);
    expect(stats.errorsByCategory["rate_limit"]).toBe(2);
    expect(stats.errorsByCategory["timeout"]).toBe(1);
  });

  it("computes retry stats", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "s1", timestamp: 1 },
      {
        type: "retry",
        runId: "s1",
        turnIndex: 0,
        phase: "attempt",
        attemptNumber: 2,
        maxAttempts: 3,
        errorMessage: "fail",
        delayMs: 10,
        timestamp: 2,
      },
      {
        type: "retry",
        runId: "s1",
        turnIndex: 0,
        phase: "attempt",
        attemptNumber: 3,
        maxAttempts: 3,
        errorMessage: "fail",
        delayMs: 20,
        timestamp: 3,
      },
      {
        type: "retry",
        runId: "s1",
        turnIndex: 0,
        phase: "exhausted",
        attemptNumber: 3,
        maxAttempts: 3,
        errorMessage: "fail",
        delayMs: 0,
        timestamp: 4,
      },
      { type: "run:end", runId: "s1", timestamp: 5, exitCode: 1 },
    ];

    const stats = computeStats(events);
    expect(stats.retryAttemptCount).toBe(2);
    expect(stats.retryExhausted).toBe(true);
  });

  it("retryExhausted is false when only attempts occur", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "s1", timestamp: 1 },
      {
        type: "retry",
        runId: "s1",
        turnIndex: 0,
        phase: "attempt",
        attemptNumber: 2,
        maxAttempts: 3,
        errorMessage: "fail",
        delayMs: 10,
        timestamp: 2,
      },
      { type: "run:end", runId: "s1", timestamp: 3, exitCode: 0 },
    ];

    const stats = computeStats(events);
    expect(stats.retryAttemptCount).toBe(1);
    expect(stats.retryExhausted).toBe(false);
  });

  it("computes duration from run:start to run:end", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "s1", timestamp: 1000 },
      { type: "run:end", runId: "s1", timestamp: 1500, exitCode: 0 },
    ];

    const stats = computeStats(events);
    expect(stats.durationMs).toBe(500);
  });

  it("returns null duration when run:start is missing", () => {
    const events: RunEvent[] = [
      { type: "run:end", runId: "s1", timestamp: 1500, exitCode: 0 },
    ];

    const stats = computeStats(events);
    expect(stats.durationMs).toBeNull();
  });

  it("returns null duration when run:end is missing", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "s1", timestamp: 1000 },
    ];

    const stats = computeStats(events);
    expect(stats.durationMs).toBeNull();
  });

  it("detects cancelled state", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "s1", timestamp: 1 },
      { type: "run:cancelled", runId: "s1", reason: "timeout", timestamp: 2 },
      { type: "run:end", runId: "s1", timestamp: 3, exitCode: 130 },
    ];

    const stats = computeStats(events);
    expect(stats.cancelled).toBe(true);
    expect(stats.cancelledReason).toBe("timeout");
    expect(stats.exitCode).toBe(130);
  });

  it("handles empty events array", () => {
    const stats = computeStats([]);
    expect(stats.eventCounts).toEqual({});
    expect(stats.turnCount).toBe(0);
    expect(stats.toolCallCounts).toEqual({});
    expect(stats.errorCount).toBe(0);
    expect(stats.errorsByCategory).toEqual({});
    expect(stats.retryAttemptCount).toBe(0);
    expect(stats.retryExhausted).toBe(false);
    expect(stats.durationMs).toBeNull();
    expect(stats.cancelled).toBe(false);
    expect(stats.cancelledReason).toBeNull();
    expect(stats.exitCode).toBeNull();
  });

  it("full integration: write with JsonlJournal, read with readJournal, compute stats", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-replay-test-"));
    const filePath = path.join(dir, "integration.jsonl");

    // Write via JsonlJournal
    const journal = new JsonlJournal(filePath);
    await journal.open();

    const events: RunEvent[] = [
      { type: "run:start", runId: "int", timestamp: 1000 },
      { type: "turn:start", runId: "int", turnIndex: 0, timestamp: 1001 },
      {
        type: "tool:call",
        runId: "int",
        turnIndex: 0,
        toolName: "search",
        args: { q: "hello" },
        timestamp: 1002,
      },
      {
        type: "tool:result",
        runId: "int",
        turnIndex: 0,
        toolName: "search",
        output: "found",
        timestamp: 1003,
      },
      {
        type: "error",
        runId: "int",
        message: "boom",
        errorType: "provider",
        errorCategory: "server_error",
        timestamp: 1004,
      },
      {
        type: "retry",
        runId: "int",
        turnIndex: 0,
        phase: "exhausted",
        attemptNumber: 3,
        maxAttempts: 3,
        errorMessage: "boom",
        delayMs: 0,
        timestamp: 1005,
      },
      { type: "run:end", runId: "int", timestamp: 1100, exitCode: 1 },
    ];

    for (const e of events) {
      await journal.append(e);
    }
    await journal.close();

    // Read via readJournal
    const result = readJournal(filePath);
    expect(result.events).toHaveLength(7);
    expect(result.warnings).toHaveLength(0);

    // Compute stats
    const stats = computeStats(result.events);
    expect(stats.turnCount).toBe(1);
    expect(stats.toolCallCounts["search"]).toBe(1);
    expect(stats.errorCount).toBe(1);
    expect(stats.errorsByCategory["server_error"]).toBe(1);
    expect(stats.retryExhausted).toBe(true);
    expect(stats.durationMs).toBe(100);
    expect(stats.exitCode).toBe(1);

    // Replay observer
    const observed: string[] = [];
    replayEvents(result.events, (e) => observed.push(e.type));
    expect(observed).toEqual([
      "run:start",
      "turn:start",
      "tool:call",
      "tool:result",
      "error",
      "retry",
      "run:end",
    ]);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("recognizes all core RunEvent types and isolates subagent run:start/run:end", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "root", timestamp: 1000 },
      { type: "subagent:spawn", runId: "root", childRunId: "sub-1", task: "help", timestamp: 1100 },
      { type: "run:start", runId: "sub-1", parentRunId: "root", timestamp: 1105 },
      { type: "run:end", runId: "sub-1", timestamp: 1200, exitCode: 0 },
      { type: "usage:record", runId: "root", turnIndex: 0, inputTokens: 10, outputTokens: 20, costUsd: 0.001, timestamp: 1300 },
      { type: "run:end", runId: "root", timestamp: 1500, exitCode: 0 },
    ];
    const filePath = makeJournalFile(events);
    try {
      const result = readJournal(filePath);
      expect(result.warnings).toHaveLength(0);
      const stats = computeStats(result.events);
      expect(stats.durationMs).toBe(500);
      expect(stats.subagentCount).toBe(1);
      expect(stats.totalInputTokens).toBe(10);
      expect(stats.totalOutputTokens).toBe(20);
      expect(stats.totalCostUsd).toBeCloseTo(0.001, 6);
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
  });

  it("reports accurate line numbers even with leading blank lines", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-replay-lines-"));
    const filePath = path.join(dir, "leading.jsonl");
    fs.writeFileSync(filePath, "\n\nnot-json\n", "utf-8");
    try {
      const result = readJournal(filePath);
      expect(result.warnings[0]!.line).toBe(3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters events by type, runId, since, and until", async () => {
    const { filterEvents } = await import("./index.js");
    const events: RunEvent[] = [
      { type: "run:start", runId: "root", timestamp: 100 },
      { type: "tool:call", runId: "root", turnIndex: 0, toolName: "read", args: {}, timestamp: 200 },
      { type: "tool:call", runId: "sub", turnIndex: 0, toolName: "grep", args: {}, timestamp: 300 },
      { type: "run:end", runId: "root", exitCode: 0, timestamp: 400 },
    ];
    expect(filterEvents(events, { types: ["tool:call"], runId: "root" })).toHaveLength(1);
    expect(filterEvents(events, { since: 200, until: 300 })).toHaveLength(2);
  });

  it("formats chronological timeline with subagent indentation and summary", async () => {
    const { formatTimeline } = await import("./index.js");
    const events: RunEvent[] = [
      { type: "run:start", runId: "root", timestamp: 1000 },
      { type: "turn:start", runId: "root", turnIndex: 0, timestamp: 1010 },
      { type: "tool:call", runId: "root", turnIndex: 0, toolName: "read", toolCallId: "t1", args: { filePath: "a.ts" }, timestamp: 1020 },
      { type: "tool:result", runId: "root", turnIndex: 0, toolName: "read", toolCallId: "t1", output: "ok", timestamp: 1055 },
      { type: "subagent:spawn", runId: "root", childRunId: "sub-1", task: "inspect", timestamp: 1060 },
      { type: "run:start", runId: "sub-1", parentRunId: "root", timestamp: 1065 },
      { type: "run:end", runId: "sub-1", exitCode: 0, timestamp: 1100 },
      { type: "usage:record", runId: "root", turnIndex: 0, inputTokens: 10, outputTokens: 20, costUsd: 0.002, timestamp: 1120 },
      { type: "run:end", runId: "root", exitCode: 0, timestamp: 1150 },
    ];
    const timeline = formatTimeline(events);
    expect(timeline).toContain("▶ run:start root");
    expect(timeline).toContain("✓ read [35ms]: ok");
    expect(timeline).toContain("  ▶ run:start sub-1 (parent=root)");
    expect(timeline).toContain("Summary:");
    expect(timeline).toContain("tokens 10/20");
    expect(timeline).toContain("cost $0.002000");
  });

  it("tracks cached and reasoning tokens and sums growing incremental costs in clean single-record journals", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "clean-1", timestamp: 1000 },
      {
        type: "usage:record",
        runId: "clean-1",
        turnIndex: 0,
        provider: "cloudbase",
        model: "hy4-flash",
        inputTokens: 4000,
        outputTokens: 1000,
        cachedTokens: 2000,
        reasoningTokens: 500,
        costUsd: 0.001,
        timestamp: 1100,
      },
      {
        type: "usage:record",
        runId: "clean-1",
        turnIndex: 1,
        provider: "cloudbase",
        model: "hy4-flash",
        inputTokens: 8000,
        outputTokens: 2000,
        cachedTokens: 6000,
        reasoningTokens: 1500,
        costUsd: 0.0025,
        timestamp: 2100,
      },
      {
        type: "usage:record",
        runId: "clean-1",
        turnIndex: 2,
        provider: "cloudbase",
        model: "hy4-flash",
        inputTokens: 12000,
        outputTokens: 3000,
        cachedTokens: 10000,
        reasoningTokens: 2000,
        costUsd: 0.004,
        timestamp: 3100,
      },
      { type: "run:end", runId: "clean-1", exitCode: 0, timestamp: 3200 },
    ];

    const stats = computeStats(events);
    expect(stats.totalInputTokens).toBe(24000);
    expect(stats.totalOutputTokens).toBe(6000);
    expect(stats.totalCachedTokens).toBe(18000);
    expect(stats.totalReasoningTokens).toBe(4000);
    // Clean single-record journal: growing incremental costs MUST be summed (not treated as cumulative!)
    expect(stats.totalCostUsd).toBeCloseTo(0.0075, 6);
  });

  it("does not mistakenly deduplicate distinct clean REPL prompt turns X-t1 and X-t2", () => {
    const events: RunEvent[] = [
      {
        type: "usage:record",
        runId: "repl-1-t1",
        turnIndex: 0,
        inputTokens: 500,
        outputTokens: 100,
        costUsd: 0.001,
        timestamp: 1000,
      },
      {
        type: "usage:record",
        runId: "repl-1-t2",
        turnIndex: 0,
        inputTokens: 500,
        outputTokens: 100,
        costUsd: 0.001,
        timestamp: 1500,
      },
    ];

    const stats = computeStats(events);
    expect(stats.totalInputTokens).toBe(1000);
    expect(stats.totalOutputTokens).toBe(200);
    expect(stats.totalCostUsd).toBeCloseTo(0.002, 6);
  });

  it("deduplicates legacy AgentLoop + REPL usage:record pairs and avoids 18x cumulative cost inflation", () => {
    const events: RunEvent[] = [{ type: "run:start", runId: "sess", timestamp: 1000 }];
    let cumulativeCost = 0;

    // Simulate an 18-turn legacy REPL session across 6 prompts (3 turns each)
    for (let i = 0; i < 18; i++) {
      const promptNum = Math.floor(i / 3) + 1;
      const turnIdx = i % 3;
      const ts = 2000 + i * 10000;
      const inputTokens = 1000 + i * 100;
      const outputTokens = 200 + i * 10;
      const cachedTokens = 500 + i * 50;
      const reasoningTokens = 100 + i * 5;
      cumulativeCost = Math.round((cumulativeCost + 0.001) * 1_000_000) / 1_000_000;

      // 1. AgentLoop record (child runId "sess-tN", omits costUsd)
      events.push({
        type: "usage:record",
        runId: `sess-t${promptNum}`,
        turnIndex: turnIdx,
        inputTokens,
        outputTokens,
        cachedTokens,
        reasoningTokens,
        timestamp: ts,
      });
      // 2. Legacy REPL record (parent runId "sess", carries cumulative session costUsd)
      events.push({
        type: "usage:record",
        runId: "sess",
        turnIndex: turnIdx,
        provider: "deepseek",
        model: "hy4-flash",
        inputTokens,
        outputTokens,
        cachedTokens,
        reasoningTokens,
        costUsd: cumulativeCost,
        timestamp: ts + 3,
      });
    }
    events.push({ type: "run:end", runId: "sess", exitCode: 0, timestamp: 200000 });

    const stats = computeStats(events);
    // Expected 1x sums:
    // input: sum_{i=0..17} (1000 + 100*i) = 18*1000 + 100*(17*18/2) = 18000 + 15300 = 33300
    // output: sum_{i=0..17} (200 + 10*i) = 3600 + 1530 = 5130
    // cached: sum_{i=0..17} (500 + 50*i) = 9000 + 7650 = 16650
    // reasoning: sum_{i=0..17} (100 + 5*i) = 1800 + 765 = 2565
    expect(stats.totalInputTokens).toBe(33300);
    expect(stats.totalOutputTokens).toBe(5130);
    expect(stats.totalCachedTokens).toBe(16650);
    expect(stats.totalReasoningTokens).toBe(2565);
    // True session cost is $0.018 (NOT $0.171 naive sum of cumulative snapshots!)
    expect(stats.totalCostUsd).toBeCloseTo(0.018, 6);
  });

  it("handles reversed/interleaved legacy duplicates, same-runId duplicates, and subagent usage isolation", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "root", timestamp: 1000 },
      // Async race: REPL record arrived before AgentLoop record, separated by assistant:text
      {
        type: "usage:record",
        runId: "root",
        turnIndex: 0,
        provider: "cloudbase",
        model: "hy4-flash",
        inputTokens: 1000,
        outputTokens: 300,
        cachedTokens: 400,
        costUsd: 0.002,
        timestamp: 1100,
      },
      { type: "assistant:text", runId: "root-t1", turnIndex: 0, content: "working", timestamp: 1101 },
      {
        type: "usage:record",
        runId: "root-t1",
        turnIndex: 0,
        inputTokens: 1000,
        outputTokens: 300,
        cachedTokens: 400,
        timestamp: 1102,
      },
      // Second turn with same-runId duplicate
      {
        type: "usage:record",
        runId: "root",
        turnIndex: 1,
        inputTokens: 2000,
        outputTokens: 500,
        cachedTokens: 1500,
        timestamp: 5000,
      },
      {
        type: "usage:record",
        runId: "root",
        turnIndex: 1,
        provider: "cloudbase",
        model: "hy4-flash",
        inputTokens: 2000,
        outputTokens: 500,
        cachedTokens: 1500,
        costUsd: 0.005,
        timestamp: 5004,
      },
      // Independent subagent single incremental usage record
      { type: "subagent:spawn", runId: "root", childRunId: "sub-1", task: "audit", timestamp: 6000 },
      {
        type: "usage:record",
        runId: "sub-1",
        turnIndex: 0,
        inputTokens: 500,
        outputTokens: 100,
        costUsd: 0.004,
        timestamp: 6500,
      },
      { type: "run:end", runId: "root", exitCode: 0, timestamp: 7000 },
    ];

    const stats = computeStats(events);
    expect(stats.totalInputTokens).toBe(3500);
    expect(stats.totalOutputTokens).toBe(900);
    expect(stats.totalCachedTokens).toBe(1900);
    // root cumulative = 0.005, sub-1 incremental = 0.004 => total = 0.009
    expect(stats.totalCostUsd).toBeCloseTo(0.009, 6);
  });

  it("sums non-monotonic legacy-paired costs instead of taking last value", () => {
    const events: RunEvent[] = [
      { type: "usage:record", runId: "r-t1", turnIndex: 0, inputTokens: 100, outputTokens: 50, timestamp: 1000 },
      { type: "usage:record", runId: "r", turnIndex: 0, inputTokens: 100, outputTokens: 50, costUsd: 0.005, timestamp: 1002 },
      { type: "usage:record", runId: "r-t1", turnIndex: 1, inputTokens: 100, outputTokens: 50, timestamp: 3000 },
      { type: "usage:record", runId: "r", turnIndex: 1, inputTokens: 100, outputTokens: 50, costUsd: 0.002, timestamp: 3002 },
    ];

    const stats = computeStats(events);
    expect(stats.totalInputTokens).toBe(200);
    expect(stats.totalOutputTokens).toBe(100);
    expect(stats.totalCostUsd).toBeCloseTo(0.007, 6);
  });

  it("formats timeline with cached/reasoning tokens, deduplicates legacy usage lines, and shows truncated run:end", async () => {
    const { formatTimeline } = await import("./index.js");
    const events: RunEvent[] = [
      { type: "run:start", runId: "sess", timestamp: 1000 },
      { type: "turn:start", runId: "sess-t1", turnIndex: 0, timestamp: 1010 },
      {
        type: "usage:record",
        runId: "sess-t1",
        turnIndex: 0,
        inputTokens: 8756,
        outputTokens: 10438,
        cachedTokens: 5760,
        reasoningTokens: 10159,
        timestamp: 2000,
      },
      {
        type: "usage:record",
        runId: "sess",
        turnIndex: 0,
        provider: "cloudbase",
        model: "hy4-flash",
        inputTokens: 8756,
        outputTokens: 10438,
        cachedTokens: 5760,
        reasoningTokens: 10159,
        costUsd: 0.0031,
        timestamp: 2002,
      },
      { type: "turn:start", runId: "sess-t1", turnIndex: 1, timestamp: 3000 },
      {
        type: "usage:record",
        runId: "sess-t1",
        turnIndex: 1,
        inputTokens: 9000,
        outputTokens: 500,
        cachedTokens: 8000,
        reasoningTokens: 200,
        timestamp: 4000,
      },
      {
        type: "usage:record",
        runId: "sess",
        turnIndex: 1,
        provider: "cloudbase",
        model: "hy4-flash",
        inputTokens: 9000,
        outputTokens: 500,
        cachedTokens: 8000,
        reasoningTokens: 200,
        costUsd: 0.0035,
        timestamp: 4003,
      },
      { type: "run:end", runId: "sess", exitCode: 0, truncated: true, timestamp: 4100 },
    ];

    const timeline = formatTimeline(events);
    // Should only render 2 usage lines (not 4!)
    const usageLines = timeline.split("\n").filter((l) => l.includes("$ usage "));
    expect(usageLines).toHaveLength(2);
    expect(usageLines[0]).toContain("in=8756 (cached=5760) out=10438 (reason=10159) $0.003100");
    // Second turn shows incremental delta $0.000400 (0.0035 - 0.0031)
    expect(usageLines[1]).toContain("in=9000 (cached=8000) out=500 (reason=200) $0.000400");
    expect(timeline).toContain("■ run:end sess exit=0 (truncated)");
    expect(timeline).toContain("tokens 17756/10938 (cached 13760, reason 10359)");
    expect(timeline).toContain("cost $0.003500");
  });
});

// ── computeToolMetrics tests ──────────────────────────────────────────────

describe("computeToolMetrics", () => {
  it("returns an empty object for empty events", () => {
    expect(computeToolMetrics([])).toEqual({});
  });

  it("computes accurate avg, p50, p95, max latencies and error counts across 20 samples", () => {
    const events: RunEvent[] = [];
    // 20 durations: 10, 20, 30, ..., 200 ms (shuffled arrival order via distinct toolCallIds)
    const durations = [
      120, 10, 200, 50, 90, 170, 30, 140, 60, 190,
      20, 110, 80, 150, 40, 180, 70, 130, 100, 160,
    ];
    durations.forEach((dur, idx) => {
      const startTs = 10_000 + idx * 1000;
      const id = `call-${idx}`;
      events.push({
        type: "tool:call",
        runId: "r1",
        turnIndex: 0,
        toolName: "read",
        toolCallId: id,
        args: { file: `f${idx}.ts` },
        timestamp: startTs,
      });
      events.push({
        type: "tool:result",
        runId: "r1",
        turnIndex: 0,
        toolName: "read",
        toolCallId: id,
        output: idx % 5 === 0 ? "Error: ENOENT" : "ok",
        timestamp: startTs + dur,
      });
    });

    const metrics: Record<string, ToolLatencyStats> = computeToolMetrics(events);
    expect(metrics.read).toBeDefined();
    // Mean of 10..200 step 10 = 105; p50 (ceil(0.5*20)=10th) = 100; p95 (ceil(0.95*20)=19th) = 190; max = 200
    expect(metrics.read).toEqual({
      count: 20,
      errorCount: 4,
      avgMs: 105,
      p50Ms: 100,
      p95Ms: 190,
      maxMs: 200,
    });
  });

  it("matches concurrent calls by runId:toolCallId and falls back to runId:toolName when toolCallId is omitted", () => {
    const events: RunEvent[] = [
      // Interleaved calls with distinct toolCallIds in same run + same toolCallId in subagent
      { type: "tool:call", runId: "root", turnIndex: 0, toolName: "bash", toolCallId: "c1", args: {}, timestamp: 1000 },
      { type: "tool:call", runId: "root", turnIndex: 0, toolName: "bash", toolCallId: "c2", args: {}, timestamp: 1010 },
      { type: "tool:call", runId: "sub1", turnIndex: 0, toolName: "bash", toolCallId: "c1", args: {}, timestamp: 1020 },
      // c2 finishes first (40ms), sub1:c1 finishes second (80ms), root:c1 finishes last (200ms)
      { type: "tool:result", runId: "root", turnIndex: 0, toolName: "bash", toolCallId: "c2", output: "ok", timestamp: 1050 },
      { type: "tool:result", runId: "sub1", turnIndex: 0, toolName: "bash", toolCallId: "c1", output: "Error: exit 1", timestamp: 1100 },
      { type: "tool:result", runId: "root", turnIndex: 0, toolName: "bash", toolCallId: "c1", output: "ok", timestamp: 1200 },
      // Tool without toolCallId matched by runId:toolName
      { type: "tool:call", runId: "root", turnIndex: 1, toolName: "grep", args: {}, timestamp: 2000 },
      { type: "tool:result", runId: "root", turnIndex: 1, toolName: "grep", output: "hit", timestamp: 2075 },
    ];

    const metrics = computeToolMetrics(events);
    // bash latencies: [40, 80, 200] -> avg = 320/3 = 106.67, p50 = 80, p95 = 200, max = 200
    expect(metrics.bash).toEqual({
      count: 3,
      errorCount: 1,
      avgMs: 106.67,
      p50Ms: 80,
      p95Ms: 200,
      maxMs: 200,
    });
    expect(metrics.grep).toEqual({
      count: 1,
      errorCount: 0,
      avgMs: 75,
      p50Ms: 75,
      p95Ms: 75,
      maxMs: 75,
    });
  });

  it("handles unmatched tool:call and clamps negative clock skew to 0", () => {
    const events: RunEvent[] = [
      { type: "tool:call", runId: "r1", turnIndex: 0, toolName: "hung", toolCallId: "h1", args: {}, timestamp: 1000 },
      { type: "tool:call", runId: "r1", turnIndex: 0, toolName: "skew", toolCallId: "s1", args: {}, timestamp: 2000 },
      { type: "tool:result", runId: "r1", turnIndex: 0, toolName: "skew", toolCallId: "s1", output: "ok", timestamp: 1950 },
    ];
    const metrics = computeToolMetrics(events);
    expect(metrics.hung).toEqual({ count: 1, errorCount: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 });
    expect(metrics.skew).toEqual({ count: 1, errorCount: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 });
  });
});

// ── formatMarkdownReport tests ────────────────────────────────────────────

describe("formatMarkdownReport", () => {
  it("renders summary table, per-tool latency/error table, and timeline code block", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "rep-1", timestamp: 1000 },
      { type: "turn:start", runId: "rep-1", turnIndex: 0, timestamp: 1050 },
      { type: "tool:call", runId: "rep-1", turnIndex: 0, toolName: "read", toolCallId: "t1", args: { filePath: "a.ts" }, timestamp: 1100 },
      { type: "tool:result", runId: "rep-1", turnIndex: 0, toolName: "read", toolCallId: "t1", output: "contents", timestamp: 1140 },
      { type: "tool:call", runId: "rep-1", turnIndex: 0, toolName: "bash", toolCallId: "t2", args: { cmd: "test" }, timestamp: 1150 },
      { type: "tool:result", runId: "rep-1", turnIndex: 0, toolName: "bash", toolCallId: "t2", output: "Error: exit 1", timestamp: 1350 },
      { type: "retry", runId: "rep-1", turnIndex: 0, phase: "attempt", attemptNumber: 2, maxAttempts: 3, errorMessage: "429", delayMs: 50, timestamp: 1400 },
      { type: "error", runId: "rep-1", message: "rate limit", errorType: "provider", errorCategory: "rate_limit", timestamp: 1410 },
      {
        type: "usage:record",
        runId: "rep-1",
        turnIndex: 0,
        inputTokens: 10_000,
        outputTokens: 2_000,
        cachedTokens: 6_000,
        reasoningTokens: 400,
        costUsd: 0.012345,
        timestamp: 1450,
      },
      { type: "run:end", runId: "rep-1", exitCode: 0, timestamp: 2500 },
    ];

    const md = formatMarkdownReport(events);
    expect(md).toContain("# Helm Execution Report");
    expect(md).toContain("## Run Summary");
    expect(md).toContain("| Run ID | `rep-1` |");
    expect(md).toContain("| Turns | 1 |");
    expect(md).toContain("| Duration | 1.50s |");
    expect(md).toContain("| Exit Code | 0 |");
    expect(md).toContain("| Input Tokens | 10,000 |");
    expect(md).toContain("| Cached Tokens | 6,000 (60.0%) |");
    expect(md).toContain("| Output Tokens | 2,000 |");
    expect(md).toContain("| Reasoning Tokens | 400 |");
    expect(md).toContain("| Cost | $0.012345 |");
    expect(md).toContain("| Errors | 1 (rate_limit: 1) |");
    expect(md).toContain("| Retries | 1 |");
    expect(md).toContain("## Tool Latency & Errors");
    expect(md).toContain("| `read` | 1 | 0 | 40ms | 40ms | 40ms | 40ms |");
    expect(md).toContain("| `bash` | 1 | 1 | 200ms | 200ms | 200ms | 200ms |");
    expect(md).toContain("## Execution Timeline");
    expect(md).toContain("```text");
    expect(md).toContain("▶ run:start rep-1");
  });

  it("handles empty events and escapes pipes and triple backticks safely", () => {
    const emptyMd = formatMarkdownReport([]);
    expect(emptyMd).toContain("# Helm Execution Report");
    expect(emptyMd).toContain("_No tool calls recorded._");
    expect(emptyMd).toContain("No events.");

    const tricky: RunEvent[] = [
      { type: "run:start", runId: "run|pipe", timestamp: 1000 },
      { type: "tool:call", runId: "run|pipe", turnIndex: 0, toolName: "tool|name", toolCallId: "1", args: {}, timestamp: 1010 },
      { type: "tool:result", runId: "run|pipe", turnIndex: 0, toolName: "tool|name", toolCallId: "1", output: "```js\ncode\n```", timestamp: 1020 },
      { type: "run:end", runId: "run|pipe", exitCode: 0, timestamp: 1030 },
    ];
    const md = formatMarkdownReport(tricky);
    expect(md).toContain("run\\|pipe");
    expect(md).toContain("tool\\|name");
    expect(md).toContain("````text");
  });
});

// ── formatHtmlReport tests ────────────────────────────────────────────────

describe("formatHtmlReport", () => {
  it("generates a self-contained HTML5 report with zero external dependencies", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "html-run", timestamp: 1000 },
      { type: "turn:start", runId: "html-run", turnIndex: 0, timestamp: 1010 },
      { type: "tool:call", runId: "html-run", turnIndex: 0, toolName: "read", toolCallId: "t1", args: { file: "a.ts" }, timestamp: 1020 },
      { type: "tool:result", runId: "html-run", turnIndex: 0, toolName: "read", toolCallId: "t1", output: "ok", timestamp: 1070 },
      { type: "tool:call", runId: "html-run", turnIndex: 0, toolName: "bash", toolCallId: "t2", args: { cmd: "fail" }, timestamp: 1080 },
      { type: "tool:result", runId: "html-run", turnIndex: 0, toolName: "bash", toolCallId: "t2", output: "Error: boom", timestamp: 1180 },
      {
        type: "usage:record",
        runId: "html-run",
        turnIndex: 0,
        inputTokens: 5000,
        outputTokens: 1000,
        cachedTokens: 4000,
        reasoningTokens: 300,
        costUsd: 0.0055,
        timestamp: 1200,
      },
      { type: "run:end", runId: "html-run", exitCode: 0, timestamp: 1500 },
    ];

    const html = formatHtmlReport(events);
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("<style>");
    expect(html).toContain("kpi-grid");
    expect(html).toContain("Token, Cache &amp; Cost Breakdown");
    expect(html).toContain("80.0%");
    expect(html).toContain("$0.005500");
    expect(html).toContain("Tool Latency &amp; Errors");
    expect(html).toContain("<code>read</code>");
    expect(html).toContain("<code>bash</code>");
    expect(html).toContain("tl-tool-ok");
    expect(html).toContain("tl-tool-error");
    expect(html).toContain("tl-usage");
    // Zero external resources or inline scripts
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<link");
  });

  it("strictly HTML-escapes all dynamic fields against XSS payloads", () => {
    const xss = `</title><script>alert("xss")</script><img src=x onerror='alert(1)'>`;
    const events: RunEvent[] = [
      { type: "run:start", runId: xss, timestamp: 1000 },
      { type: "turn:start", runId: xss, turnIndex: 0, timestamp: 1010 },
      {
        type: "tool:call",
        runId: xss,
        turnIndex: 0,
        toolName: `<b>${xss}</b>`,
        toolCallId: "x1",
        args: { payload: xss },
        timestamp: 1020,
      },
      {
        type: "tool:result",
        runId: xss,
        turnIndex: 0,
        toolName: `<b>${xss}</b>`,
        toolCallId: "x1",
        output: `Error: ${xss}`,
        timestamp: 1040,
      },
      {
        type: "assistant:text",
        runId: xss,
        turnIndex: 0,
        content: `Hello ${xss}`,
        timestamp: 1050,
      },
      {
        type: "error",
        runId: xss,
        message: xss,
        errorType: "provider",
        errorCategory: xss,
        timestamp: 1060,
      },
      { type: "run:end", runId: xss, exitCode: 1, timestamp: 1100 },
    ];

    const html = formatHtmlReport(events);
    // Raw unescaped dangerous tags/attributes must NEVER appear anywhere in HTML
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img ");
    expect(html).not.toContain("onerror='");
    expect(html).not.toContain("<b>");
    // Escaped entities MUST be present
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;/title&gt;");
    expect(html).toContain("&quot;xss&quot;");
  });

  it("renders cleanly for empty events", () => {
    const html = formatHtmlReport([]);
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("No token usage recorded.");
    expect(html).toContain("No tool calls recorded.");
    expect(html).toContain("No events.");
  });
});

// ── compareRuns & formatComparisonMarkdown tests ──────────────────────────

describe("compareRuns & formatComparisonMarkdown", () => {
  it("computes accurate absolute and percentage deltas across all metrics and tools", () => {
    const baseline: RunEvent[] = [
      { type: "run:start", runId: "base-run", timestamp: 1000 },
      { type: "turn:start", runId: "base-run", turnIndex: 0, timestamp: 1010 },
      { type: "tool:call", runId: "base-run", turnIndex: 0, toolName: "read", toolCallId: "b1", args: {}, timestamp: 1020 },
      { type: "tool:result", runId: "base-run", turnIndex: 0, toolName: "read", toolCallId: "b1", output: "ok", timestamp: 1060 },
      { type: "tool:call", runId: "base-run", turnIndex: 0, toolName: "read", toolCallId: "b2", args: {}, timestamp: 1070 },
      { type: "tool:result", runId: "base-run", turnIndex: 0, toolName: "read", toolCallId: "b2", output: "Error: enoent", timestamp: 1150 },
      { type: "error", runId: "base-run", message: "429", errorType: "provider", errorCategory: "rate_limit", timestamp: 1200 },
      { type: "retry", runId: "base-run", turnIndex: 0, phase: "attempt", attemptNumber: 2, maxAttempts: 3, errorMessage: "429", delayMs: 50, timestamp: 1210 },
      { type: "turn:start", runId: "base-run", turnIndex: 1, timestamp: 1300 },
      {
        type: "usage:record",
        runId: "base-run",
        turnIndex: 0,
        inputTokens: 10_000,
        cachedTokens: 2_000,
        outputTokens: 2_000,
        reasoningTokens: 500,
        costUsd: 0.01,
        timestamp: 1500,
      },
      { type: "run:end", runId: "base-run", exitCode: 1, timestamp: 3000 },
    ];

    const candidate: RunEvent[] = [
      { type: "run:start", runId: "cand-run", timestamp: 5000 },
      { type: "turn:start", runId: "cand-run", turnIndex: 0, timestamp: 5010 },
      { type: "tool:call", runId: "cand-run", turnIndex: 0, toolName: "read", toolCallId: "c1", args: {}, timestamp: 5020 },
      { type: "tool:result", runId: "cand-run", turnIndex: 0, toolName: "read", toolCallId: "c1", output: "ok", timestamp: 5050 },
      { type: "tool:call", runId: "cand-run", turnIndex: 0, toolName: "grep", toolCallId: "c2", args: {}, timestamp: 5060 },
      { type: "tool:result", runId: "cand-run", turnIndex: 0, toolName: "grep", toolCallId: "c2", output: "match", timestamp: 5080 },
      {
        type: "usage:record",
        runId: "cand-run",
        turnIndex: 0,
        inputTokens: 8_000,
        cachedTokens: 6_000,
        outputTokens: 1_500,
        reasoningTokens: 250,
        costUsd: 0.005,
        timestamp: 5500,
      },
      { type: "run:end", runId: "cand-run", exitCode: 0, timestamp: 6000 },
    ];

    const cmp: RunComparison = compareRuns(baseline, candidate);
    expect(cmp.baseline.runId).toBe("base-run");
    expect(cmp.candidate.runId).toBe("cand-run");

    // Turns: 2 -> 1 (-1, -50%)
    expect(cmp.deltas.turns).toEqual({ baseline: 2, candidate: 1, delta: -1, pctChange: -50 });
    // Duration: 2000ms -> 1000ms (-1000ms, -50%)
    expect(cmp.deltas.durationMs).toEqual({ baseline: 2000, candidate: 1000, delta: -1000, pctChange: -50 });
    // Exit code: 1 -> 0 (changed)
    expect(cmp.deltas.exitCode).toEqual({ baseline: 1, candidate: 0, changed: true });
    // Errors: 1 -> 0 (-1, -100%); Retries: 1 -> 0 (-1, -100%)
    expect(cmp.deltas.errorCount).toEqual({ baseline: 1, candidate: 0, delta: -1, pctChange: -100 });
    expect(cmp.deltas.retryAttemptCount).toEqual({ baseline: 1, candidate: 0, delta: -1, pctChange: -100 });
    // Tokens & cache hit rate
    expect(cmp.deltas.totalInputTokens).toEqual({ baseline: 10_000, candidate: 8_000, delta: -2_000, pctChange: -20 });
    expect(cmp.deltas.totalCachedTokens).toEqual({ baseline: 2_000, candidate: 6_000, delta: 4_000, pctChange: 200 });
    expect(cmp.deltas.totalOutputTokens).toEqual({ baseline: 2_000, candidate: 1_500, delta: -500, pctChange: -25 });
    expect(cmp.deltas.totalReasoningTokens).toEqual({ baseline: 500, candidate: 250, delta: -250, pctChange: -50 });
    // Cache hit rate: 0.2 -> 0.75 (+0.55, +275%)
    expect(cmp.deltas.cacheHitRate).toEqual({ baseline: 0.2, candidate: 0.75, delta: 0.55, pctChange: 275 });
    // Cost: 0.01 -> 0.005 (-0.005, -50%)
    expect(cmp.deltas.totalCostUsd).toEqual({ baseline: 0.01, candidate: 0.005, delta: -0.005, pctChange: -50 });

    // Per-tool deltas:
    // read: base count=2 avg=(40+80)/2=60ms err=1; cand count=1 avg=30ms err=0
    expect(cmp.tools.read).toEqual({
      toolName: "read",
      baselineCount: 2,
      candidateCount: 1,
      countDelta: -1,
      countPctChange: -50,
      baselineErrorCount: 1,
      candidateErrorCount: 0,
      errorCountDelta: -1,
      baselineAvgMs: 60,
      candidateAvgMs: 30,
      avgMsDelta: -30,
      avgMsPctChange: -50,
    });
    // grep: only in candidate (zero baseline -> pctChange === null, no Infinity/NaN)
    expect(cmp.tools.grep).toEqual({
      toolName: "grep",
      baselineCount: 0,
      candidateCount: 1,
      countDelta: 1,
      countPctChange: null,
      baselineErrorCount: 0,
      candidateErrorCount: 0,
      errorCountDelta: 0,
      baselineAvgMs: 0,
      candidateAvgMs: 20,
      avgMsDelta: 20,
      avgMsPctChange: null,
    });

    const md = formatComparisonMarkdown(cmp, { baseline: "v1 | base", candidate: "v2" });
    expect(md).toContain("# Helm Run Comparison");
    expect(md).toContain("| Metric | v1 \\| base | v2 | Delta | % Change |");
    expect(md).toContain("| Turns | 2 | 1 | -1 | -50.0% |");
    expect(md).toContain("| Duration | 2.00s | 1.00s | -1.00s | -50.0% |");
    expect(md).toContain("| Exit Code | 1 | 0 | changed | - |");
    expect(md).toContain("| Cache Hit Rate | 20.0% | 75.0% | +55.0pp | +275.0% |");
    expect(md).toContain("| Cost | $0.010000 | $0.005000 | -$0.005000 | -50.0% |");
    expect(md).toContain("| `read` | 2 | 1 | -1 (-50.0%) | 60ms | 30ms | -30ms (-50.0%) |");
    expect(md).toContain("| `grep` | 0 | 1 | +1 | 0ms | 20ms | +20ms |");
  });

  it("handles zero baselines, empty runs, and null durations safely without NaN/Infinity", () => {
    const cmp = compareRuns([], []);
    expect(cmp.deltas.turns.pctChange).toBeNull();
    expect(cmp.deltas.durationMs).toEqual({ baseline: null, candidate: null, delta: null, pctChange: null });
    expect(cmp.deltas.totalCostUsd.pctChange).toBeNull();
    expect(cmp.deltas.exitCode).toEqual({ baseline: null, candidate: null, changed: false });
    expect(cmp.tools).toEqual({});

    const md = formatComparisonMarkdown(cmp);
    expect(md).toContain("| Metric | Baseline | Candidate | Delta | % Change |");
    expect(md).toContain("| Duration | N/A | N/A | N/A | N/A |");
    expect(md).toContain("_No tool calls recorded in either run._");
    expect(md).not.toContain("| Subagents |");
    expect(md).not.toContain("NaN");
    expect(md).not.toContain("Infinity");
  });
});

// ── Subagent observability & breakdown tests ──────────────────────────────

describe("SubagentStats, timeline metrics, report tables, and comparison row", () => {
  it("builds subagentStats without double-counting top-level totals and renders timeline/MD/HTML/comparison cleanly", async () => {
    const { formatTimeline } = await import("./index.js");
    const events: RunEvent[] = [
      { type: "run:start", runId: "root", timestamp: 1000 },
      { type: "turn:start", runId: "root", turnIndex: 0, timestamp: 1010 },
      {
        type: "usage:record",
        runId: "root",
        turnIndex: 0,
        inputTokens: 1000,
        outputTokens: 200,
        costUsd: 0.001,
        timestamp: 1050,
      },
      // Subagent 1: has BOTH child usage:record AND inline subagent:complete metrics
      { type: "subagent:spawn", runId: "root", childRunId: "sub-1", task: "inspect code", timestamp: 1100 },
      { type: "run:start", runId: "sub-1", parentRunId: "root", timestamp: 1105 },
      { type: "turn:start", runId: "sub-1", turnIndex: 0, timestamp: 1110 },
      { type: "turn:start", runId: "sub-1", turnIndex: 1, timestamp: 1500 },
      {
        type: "usage:record",
        runId: "sub-1",
        turnIndex: 0,
        inputTokens: 2000,
        outputTokens: 500,
        costUsd: 0.002,
        timestamp: 1800,
      },
      { type: "run:end", runId: "sub-1", exitCode: 0, timestamp: 2350 },
      {
        type: "subagent:complete",
        runId: "sub-1",
        parentRunId: "root",
        exitCode: 0,
        summary: "done",
        turns: 2,
        durationMs: 1250,
        inputTokens: 2000,
        outputTokens: 500,
        costUsd: 0.002,
        timestamp: 2355,
      },
      // Subagent 2: timedOut + budgetExceeded + XSS payload in runId
      { type: "subagent:spawn", runId: "root", childRunId: "sub-<img src=x>", task: "deep search", timestamp: 2400 },
      { type: "run:start", runId: "sub-<img src=x>", parentRunId: "root", timestamp: 2405 },
      { type: "turn:start", runId: "sub-<img src=x>", turnIndex: 0, timestamp: 2410 },
      {
        type: "usage:record",
        runId: "sub-<img src=x>",
        turnIndex: 0,
        inputTokens: 500,
        outputTokens: 100,
        costUsd: 0.0005,
        timestamp: 2600,
      },
      { type: "run:end", runId: "sub-<img src=x>", exitCode: 1, timestamp: 2900 },
      {
        type: "subagent:complete",
        runId: "sub-<img src=x>",
        parentRunId: "root",
        exitCode: 1,
        summary: "stopped",
        turns: 1,
        durationMs: 500,
        inputTokens: 500,
        outputTokens: 100,
        costUsd: 0.0005,
        timedOut: true,
        budgetExceeded: true,
        timestamp: 2905,
      },
      { type: "run:end", runId: "root", exitCode: 0, timestamp: 3500 },
    ];

    const stats = computeStats(events);
    // ZERO double-counting: top-level totals = root (1000/200/$0.001) + sub-1 (2000/500/$0.002) + sub-2 (500/100/$0.0005)
    expect(stats.totalInputTokens).toBe(3500);
    expect(stats.totalOutputTokens).toBe(800);
    expect(stats.totalCostUsd).toBe(0.0035);

    expect(stats.subagentCount).toBe(2);
    expect(stats.subagentStats).toBeDefined();
    expect(stats.subagentStats).toMatchObject({
      count: 2,
      completedCount: 2,
      failedCount: 1,
      timedOutCount: 1,
      budgetExceededCount: 1,
      totalTurns: 3,
      totalDurationMs: 1750,
      totalInputTokens: 2500,
      totalOutputTokens: 600,
      totalCostUsd: 0.0025,
    });
    expect(stats.subagentStats!.runs).toHaveLength(2);
    expect(stats.subagentStats!.runs[0]).toMatchObject({
      runId: "sub-1",
      parentRunId: "root",
      task: "inspect code",
      exitCode: 0,
      turns: 2,
      durationMs: 1250,
      inputTokens: 2000,
      outputTokens: 500,
      costUsd: 0.002,
      timedOut: false,
      budgetExceeded: false,
    });

    // Timeline shows (N turns · X.Xs · $Y) + flags
    const timeline = formatTimeline(events);
    expect(timeline).toContain("🏁 subagent sub-1 done exit=0 (2 turns · 1.25s · $0.002000)");
    expect(timeline).toContain("1 turn · 500ms · $0.000500 · timed out · budget exceeded");

    // Markdown report renders ## Subagents breakdown table
    const md = formatMarkdownReport(events);
    expect(md).toContain("## Subagents");
    expect(md).toContain("| Subagent | Parent | Exit | Turns | Duration | Tokens (in/out) | Cost | Flags |");
    expect(md).toContain("| `sub-1` | `root` | 0 | 2 | 1.25s | 2,000 / 500 | $0.002000 | - |");
    expect(md).toContain("timed_out, budget_exceeded");

    // HTML report renders <h2>Subagents</h2> and strictly escapes XSS in runId
    const html = formatHtmlReport(events);
    expect(html).toContain("<h2>Subagents</h2>");
    expect(html).toContain("<code>sub-1</code>");
    expect(html).not.toContain("<img src=x>");
    expect(html).toContain("sub-&lt;img src=x&gt;");
    expect(html).toContain("timed_out, budget_exceeded");

    // Comparison includes Subagents row when either run has subagents
    const baseNoSub: RunEvent[] = [
      { type: "run:start", runId: "base", timestamp: 1000 },
      { type: "run:end", runId: "base", exitCode: 0, timestamp: 2000 },
    ];
    const cmp = compareRuns(baseNoSub, events);
    expect(cmp.deltas.subagents).toEqual({ baseline: 0, candidate: 2, delta: 2, pctChange: null });
    const cmpMd = formatComparisonMarkdown(cmp);
    expect(cmpMd).toContain("| Subagents | 0 | 2 | +2 | N/A |");
  });

  it("prefers derived childUsage.costUsd when subagent:complete carries a zero costUsd placeholder", () => {
    const events: RunEvent[] = [
      { type: "run:start", runId: "root", timestamp: 1000 },
      { type: "subagent:spawn", runId: "root", childRunId: "sub-zero", task: "check", timestamp: 1100 },
      { type: "run:start", runId: "sub-zero", parentRunId: "root", timestamp: 1105 },
      {
        type: "usage:record",
        runId: "sub-zero",
        turnIndex: 0,
        inputTokens: 1000,
        outputTokens: 200,
        costUsd: 0.0042,
        timestamp: 1200,
      },
      {
        type: "subagent:complete",
        runId: "sub-zero",
        parentRunId: "root",
        exitCode: 0,
        summary: "done",
        turns: 1,
        durationMs: 150,
        costUsd: 0, // Zero placeholder must NOT mask derived childUsage.costUsd
        timestamp: 1250,
      },
      { type: "run:end", runId: "root", exitCode: 0, timestamp: 1300 },
    ];

    const stats = computeStats(events);
    expect(stats.totalCostUsd).toBe(0.0042);
    expect(stats.subagentStats?.runs[0]?.costUsd).toBe(0.0042);
    expect(stats.subagentStats?.totalCostUsd).toBe(0.0042);
  });

  it("supports TimelineFilterOptions (toolName, errorsOnly, runId) on formatTimeline", async () => {
    const { formatTimeline } = await import("./index.js");
    const events: RunEvent[] = [
      { type: "run:start", runId: "root", timestamp: 1000 },
      { type: "turn:start", runId: "root", turnIndex: 0, timestamp: 1010 },
      { type: "tool:call", runId: "root", turnIndex: 0, toolName: "read", toolCallId: "t1", args: { path: "a.ts" }, timestamp: 1020 },
      { type: "tool:result", runId: "root", turnIndex: 0, toolName: "read", toolCallId: "t1", output: "ok", timestamp: 1050 },
      { type: "tool:call", runId: "root", turnIndex: 0, toolName: "bash", toolCallId: "t2", args: { command: "false" }, timestamp: 1060 },
      { type: "tool:result", runId: "root", turnIndex: 0, toolName: "bash", toolCallId: "t2", output: "Error: exit 1", timestamp: 1120 },
      { type: "permission:denied", runId: "root", turnIndex: 0, toolName: "write", reason: "plan mode", timestamp: 1130 },
      { type: "error", runId: "root", message: "rate limited", errorType: "provider", errorCategory: "rate_limit", timestamp: 1140 },
      { type: "retry", runId: "root", turnIndex: 0, phase: "attempt", attemptNumber: 2, maxAttempts: 3, errorMessage: "rate limited", delayMs: 50, timestamp: 1150 },
      { type: "subagent:spawn", runId: "root", childRunId: "sub-a", task: "helper", timestamp: 1200 },
      { type: "run:start", runId: "sub-a", parentRunId: "root", timestamp: 1205 },
      { type: "tool:call", runId: "sub-a", turnIndex: 0, toolName: "read", toolCallId: "s1", args: { path: "b.ts" }, timestamp: 1210 },
      { type: "tool:result", runId: "sub-a", turnIndex: 0, toolName: "read", toolCallId: "s1", output: "b-ok", timestamp: 1240 },
      { type: "run:end", runId: "sub-a", exitCode: 0, timestamp: 1260 },
      { type: "subagent:complete", runId: "sub-a", parentRunId: "root", exitCode: 0, summary: "ok", timestamp: 1265 },
      { type: "subagent:spawn", runId: "root", childRunId: "sub-fail", task: "broken", timestamp: 1300 },
      { type: "subagent:complete", runId: "sub-fail", parentRunId: "root", exitCode: 1, summary: "boom", timestamp: 1350 },
      { type: "run:end", runId: "root", exitCode: 1, timestamp: 1400 },
    ];

    // 1. toolName filter: keeps matching tool calls/results + structural run/subagent frames
    const readOnly = formatTimeline(events, { toolName: "read" });
    expect(readOnly).toContain("▶ run:start root");
    expect(readOnly).toContain("⚙ read(");
    expect(readOnly).toContain("✓ read [30ms]");
    expect(readOnly).toContain("🤖 spawn subagent sub-a");
    expect(readOnly).toContain("🏁 subagent sub-a done");
    expect(readOnly).toContain("■ run:end root exit=1");
    expect(readOnly).not.toContain("⚙ bash(");
    expect(readOnly).not.toContain("rate limited");
    expect(readOnly).not.toContain("── turn 0 ──");

    // 2. errorsOnly filter: keeps error/retry/perm denied/failed tool:result (with duration!)/failed subagent:complete + run:start/run:end
    const errsOnly = formatTimeline(events, { errorsOnly: true });
    expect(errsOnly).toContain("▶ run:start root");
    expect(errsOnly).toContain("✗ bash [60ms]: Error: exit 1");
    expect(errsOnly).toContain("⊘ perm denied write: plan mode");
    expect(errsOnly).toContain("✗ error (rate_limit): rate limited");
    expect(errsOnly).toContain("↻ retry attempt (2/3)");
    expect(errsOnly).toContain("🏁 subagent sub-fail done exit=1");
    expect(errsOnly).toContain("■ run:end root exit=1");
    expect(errsOnly).not.toContain("⚙ read(");
    expect(errsOnly).not.toContain("✓ read");
    expect(errsOnly).not.toContain("🏁 subagent sub-a done exit=0");

    // 3. runId filter: keeps events belonging to sub-a plus its subagent:spawn frame
    const subOnly = formatTimeline(events, { runId: "sub-a" });
    expect(subOnly).toContain("🤖 spawn subagent sub-a");
    expect(subOnly).toContain("▶ run:start sub-a (parent=root)");
    expect(subOnly).toContain("⚙ read(");
    expect(subOnly).toContain("✓ read [30ms]: b-ok");
    expect(subOnly).toContain("🏁 subagent sub-a done exit=0");
    expect(subOnly).not.toContain("▶ run:start root");
    expect(subOnly).not.toContain("⚙ bash(");
    expect(subOnly).not.toContain("sub-fail");

    // 4. Non-matching runId returns clean message
    expect(formatTimeline(events, { runId: "does-not-exist" })).toBe("No matching events.");
  });
});
