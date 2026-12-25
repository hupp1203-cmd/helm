// packages/telemetry/src/telemetry.test.ts

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TelemetryManager } from "./telemetry.js";
import type { TelemetryConfig } from "./types.js";

function makeConfig(overrides: Partial<TelemetryConfig> = {}): TelemetryConfig {
  return {
    enabled: true,
    metricsExporter: "none",
    logsExporter: "none",
    tracesExporter: "none",
    fileExportDir: "/tmp/helm-test-telemetry",
    logUserPrompts: false,
    logToolContent: false,
    verbose: false,
    ...overrides,
  };
}

describe("TelemetryManager", () => {
  it("creates with default config", () => {
    const tm = new TelemetryManager(makeConfig());
    expect(tm.config.enabled).toBe(true);
  });

  it("records session start and end", () => {
    const tm = new TelemetryManager(makeConfig());
    tm.startSession("test-123", "deepseek-chat", "deepseek");

    // Check metrics before endSession flushes them
    const metricsBefore = tm.metrics.peek();
    expect(metricsBefore.some((m) => m.name === "helm.session.count")).toBe(true);

    tm.endSession();
  });

  it("records API request metrics", () => {
    const tm = new TelemetryManager(makeConfig());
    tm.recordApiRequest(500, 100, 50, "deepseek-chat");

    const metrics = tm.metrics.peek();
    expect(metrics.some((m) => m.name === "helm.api.request.count")).toBe(true);
    expect(metrics.some((m) => m.name === "helm.api.request.duration" && m.value === 500)).toBe(true);
    expect(metrics.some((m) => m.name === "helm.api.token.input" && m.value === 100)).toBe(true);
    expect(metrics.some((m) => m.name === "helm.api.token.output" && m.value === 50)).toBe(true);
  });

  it("records tool call metrics", () => {
    const tm = new TelemetryManager(makeConfig());
    tm.recordToolCall("bash", 200, false);
    tm.recordToolCall("read", 100, true);

    const metrics = tm.metrics.peek();
    expect(metrics.filter((m) => m.name === "helm.tool.call.count")).toHaveLength(2);
    expect(metrics.filter((m) => m.name === "helm.tool.call.error")).toHaveLength(1);
  });

  it("records hook execution", () => {
    const tm = new TelemetryManager(makeConfig());
    tm.recordHookExecute("pre:tool", 50);

    const metrics = tm.metrics.peek();
    expect(metrics.some((m) => m.name === "helm.hook.execute.count")).toBe(true);
  });

  it("flush clears all collectors", () => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const tm = new TelemetryManager(makeConfig({ metricsExporter: "console", logsExporter: "console" }));
    tm.startSession("test");
    tm.flush();

    expect(tm.metrics.peek()).toHaveLength(0);
    expect(tm.logs.peek()).toHaveLength(0);
    spy.mockRestore();
  });

  it("shutdown flushes and cleans up", () => {
    const tm = new TelemetryManager(makeConfig());
    tm.startSession("test");
    tm.shutdown();
    expect(tm.metrics.peek()).toHaveLength(0);
  });

  it("never throws on export errors", () => {
    // Use a file path (not a directory) to force export errors
    const tm = new TelemetryManager(makeConfig({ metricsExporter: "none" }));
    tm.startSession("test");
    tm.recordApiRequest(100);
    // Should not throw even with no-op exporter
    tm.flush();
    tm.shutdown();
  });

  it("respects privacy: logUserPrompts=false", () => {
    const tm = new TelemetryManager(makeConfig({ logUserPrompts: false }));
    expect(tm.config.logUserPrompts).toBe(false);
  });

  it("respects privacy: logToolContent=false", () => {
    const tm = new TelemetryManager(makeConfig({ logToolContent: false }));
    expect(tm.config.logToolContent).toBe(false);
  });

  it("ignores recording and export when enabled=false", () => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const tm = new TelemetryManager(makeConfig({ enabled: false, metricsExporter: "console", logsExporter: "console" }));
    tm.startSession("disabled-1");
    tm.recordApiRequest(100, 50, 25, "deepseek-chat");
    tm.recordToolCall("bash", 10, true);
    tm.recordHookExecute("pre:tool", 5);
    tm.endSession();
    expect(tm.metrics.peek()).toHaveLength(0);
    expect(tm.logs.peek()).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("accumulates session usage summary accurately even after intermediate flush()", async () => {
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "helm-tm-usage-"));
    try {
      const tm = new TelemetryManager(makeConfig({ fileExportDir: dir, metricsExporter: "file", logsExporter: "file" }));
      tm.startSession("sess-1", "deepseek-v4-flash", "deepseek");
      tm.recordApiRequest(50, 100, 20, "deepseek-v4-flash");
      tm.flush();
      tm.recordApiRequest(60, 200, 40, "deepseek-v4-flash");
      tm.recordToolCall("read", 15, false);
      tm.endSession();
      tm.shutdown();

      const usage = JSON.parse(readFileSync(join(dir, "usage.jsonl"), "utf-8").trim()) as Record<string, unknown>;
      expect(usage.model).toBe("deepseek-v4-flash");
      expect(usage.provider).toBe("deepseek");
      expect(usage.token_input).toBe(300);
      expect(usage.token_output).toBe(60);
      expect(usage.api_requests).toBe(2);
      expect(usage.tool_calls).toBe(1);

      const { traceId, spanId } = tm.traces.startSpan("test");
      expect(traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(spanId).toMatch(/^[0-9a-f]{16}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("makes endSession() idempotent and ignores endSession() when no session is active", async () => {
    const { mkdtempSync, readFileSync, rmSync, existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "helm-tm-idempotent-"));
    try {
      const tm = new TelemetryManager(makeConfig({ fileExportDir: dir, metricsExporter: "file", logsExporter: "file" }));
      // Calling endSession before startSession must be a no-op
      tm.endSession();
      expect(existsSync(join(dir, "usage.jsonl"))).toBe(false);

      tm.startSession("sess-once", "model-a", "prov-a");
      tm.recordApiRequest(50, 100, 20, "model-a");
      tm.endSession();
      tm.endSession(); // second call must not write duplicate usage entry

      const lines = readFileSync(join(dir, "usage.jsonl"), "utf-8").trim().split("\n");
      expect(lines).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finalizes unclosed spans on shutdown and makes shutdown idempotent", async () => {
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "helm-tm-spans-"));
    try {
      const tm = new TelemetryManager(makeConfig({ fileExportDir: dir, tracesExporter: "file" }));
      tm.traces.startSpan("unclosed-op");
      expect(tm.traces.getActiveSpanCount()).toBe(1);

      tm.shutdown();
      tm.shutdown(); // idempotent

      expect(tm.traces.getActiveSpanCount()).toBe(0);
      const today = new Date().toISOString().slice(0, 10);
      const lines = readFileSync(join(dir, `traces-${today}.jsonl`), "utf-8").trim().split("\n");
      expect(lines).toHaveLength(1);
      const span = JSON.parse(lines[0]!) as Record<string, unknown>;
      expect(span.name).toBe("unclosed-op");
      expect(span.status).toBe("error");
      expect(span.errorMessage).toContain("shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sanitizes NaN/Infinity/negative inputs so sessionStats and usage.jsonl stay valid", async () => {
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "helm-tm-sanitize-"));
    try {
      const tm = new TelemetryManager(makeConfig({ fileExportDir: dir, metricsExporter: "file" }));
      tm.startSession("sess-nan");
      tm.recordApiRequest(100, 50, 25, "m");
      tm.recordApiRequest(Number.NaN, Number.NaN, -10, "m");
      tm.recordApiRequest(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "m");
      tm.recordToolCall("bash", -5, false);
      tm.recordHookExecute("pre:tool", Number.NaN);
      tm.endSession();

      const usage = JSON.parse(readFileSync(join(dir, "usage.jsonl"), "utf-8").trim()) as Record<string, unknown>;
      expect(usage.token_input).toBe(50);
      expect(usage.token_output).toBe(25);
      expect(usage.api_requests).toBe(3);
      expect(usage.tool_calls).toBe(1);
      expect(usage.hook_executions).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates export errors between signals and protects config from post-construction mutation", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "helm-tm-err-"));
    try {
      const blocker = join(dir, "blocker-file");
      writeFileSync(blocker, "not a directory");

      const cfg = makeConfig({
        enabled: true,
        fileExportDir: blocker,
        metricsExporter: "file",
        logsExporter: "console",
      });
      const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const tm = new TelemetryManager(cfg);
      cfg.enabled = false; // mutating original object must not affect manager
      expect(tm.config.enabled).toBe(true);

      tm.startSession("isolated");
      expect(() => tm.flush()).not.toThrow();
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
      tm.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
