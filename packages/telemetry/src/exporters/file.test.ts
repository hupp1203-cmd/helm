// packages/telemetry/src/exporters/file.test.ts

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync, chmodSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FileExporter } from "./file.js";

describe("FileExporter", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "helm-telemetry-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("exports metrics to daily JSONL file", () => {
    const exporter = new FileExporter(tempDir);
    exporter.exportMetrics([
      { name: "test.counter", type: "counter", value: 5, timestamp: "2026-01-01T00:00:00Z" },
    ]);

    const today = new Date().toISOString().slice(0, 10);
    const file = join(tempDir, `metrics-${today}.jsonl`);
    expect(existsSync(file)).toBe(true);

    const content = readFileSync(file, "utf-8").trim();
    const parsed = JSON.parse(content);
    expect(parsed.name).toBe("test.counter");
    expect(parsed.value).toBe(5);
  });

  it("exports logs to daily JSONL file", () => {
    const exporter = new FileExporter(tempDir);
    exporter.exportLogs([
      { level: "info", event: "test", timestamp: "2026-01-01T00:00:00Z" },
    ]);

    const today = new Date().toISOString().slice(0, 10);
    const file = join(tempDir, `logs-${today}.jsonl`);
    expect(existsSync(file)).toBe(true);
  });

  it("exports spans to daily JSONL file", () => {
    const exporter = new FileExporter(tempDir);
    exporter.exportSpans([
      { name: "span", traceId: "a", spanId: "b", startTime: "2026-01-01T00:00:00Z" },
    ]);

    const today = new Date().toISOString().slice(0, 10);
    const file = join(tempDir, `traces-${today}.jsonl`);
    expect(existsSync(file)).toBe(true);
  });

  it("exports usage to usage.jsonl", () => {
    const exporter = new FileExporter(tempDir);
    exporter.exportUsage({
      session_id: "test-session",
      start_time: "2026-01-01T00:00:00Z",
      end_time: "2026-01-01T00:30:00Z",
      token_input: 100,
      token_output: 50,
      tool_calls: 3,
      tool_errors: 0,
      api_requests: 2,
      hook_executions: 1,
    });

    const file = join(tempDir, "usage.jsonl");
    expect(existsSync(file)).toBe(true);

    const content = readFileSync(file, "utf-8").trim();
    const parsed = JSON.parse(content);
    expect(parsed.session_id).toBe("test-session");
    expect(parsed.token_input).toBe(100);
  });

  it("appends multiple entries to same file", () => {
    const exporter = new FileExporter(tempDir);
    exporter.exportMetrics([{ name: "a", type: "counter", value: 1, timestamp: "" }]);
    exporter.exportMetrics([{ name: "b", type: "counter", value: 2, timestamp: "" }]);

    const today = new Date().toISOString().slice(0, 10);
    const content = readFileSync(join(tempDir, `metrics-${today}.jsonl`), "utf-8").trim();
    const lines = content.split("\n");
    expect(lines).toHaveLength(2);
  });

  it("creates nested missing directory and recreates it if deleted mid-session", () => {
    const nested = join(tempDir, "a", "b", "c");
    const exporter = new FileExporter(nested);
    exporter.exportMetrics([{ name: "first", type: "counter", value: 1, timestamp: "" }]);
    expect(existsSync(nested)).toBe(true);

    // Delete directory after construction
    rmSync(nested, { recursive: true, force: true });
    expect(existsSync(nested)).toBe(false);

    // Subsequent export recreates directory and succeeds
    exporter.exportMetrics([{ name: "second", type: "counter", value: 2, timestamp: "" }]);
    const today = new Date().toISOString().slice(0, 10);
    const content = readFileSync(join(nested, `metrics-${today}.jsonl`), "utf-8").trim();
    expect(JSON.parse(content).name).toBe("second");
  });

  it("handles unwritable or non-directory export paths non-fatally", () => {
    const blockerFile = join(tempDir, "not-a-dir");
    writeFileSync(blockerFile, "file content");

    const fileExporter = new FileExporter(blockerFile);
    expect(() => {
      fileExporter.exportMetrics([{ name: "a", type: "counter", value: 1, timestamp: "" }]);
      fileExporter.exportLogs([{ level: "info", event: "e", timestamp: "" }]);
      fileExporter.exportSpans([{ name: "s", traceId: "a", spanId: "b", startTime: "" }]);
      fileExporter.flush();
      fileExporter.shutdown();
    }).not.toThrow();

    if (process.platform !== "win32") {
      const readOnlyDir = join(tempDir, "readonly");
      const roExporter = new FileExporter(readOnlyDir);
      chmodSync(readOnlyDir, 0o500);
      try {
        expect(() =>
          roExporter.exportMetrics([{ name: "x", type: "counter", value: 1, timestamp: "" }]),
        ).not.toThrow();
      } finally {
        chmodSync(readOnlyDir, 0o700);
      }
    }
  });

  it("safely serializes circular references, BigInt, and throwing getters without dropping entries", () => {
    const exporter = new FileExporter(tempDir);
    const circular: Record<string, unknown> = { count: BigInt(123) };
    circular.self = circular;
    const withThrowingGetter: Record<string, unknown> = { ok: "yes" };
    Object.defineProperty(withThrowingGetter, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter failed");
      },
    });

    exporter.exportLogs([
      { level: "info", event: "circ", attributes: circular, timestamp: "t1" },
      { level: "warn", event: "getter", attributes: withThrowingGetter, timestamp: "t2" },
    ]);

    const today = new Date().toISOString().slice(0, 10);
    const lines = readFileSync(join(tempDir, `logs-${today}.jsonl`), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect((lines[0]!.attributes as Record<string, unknown>).count).toBe("123");
    expect((lines[0]!.attributes as Record<string, unknown>).self).toBe("[Circular]");
    expect((lines[1]!.attributes as Record<string, unknown>).ok).toBe("yes");
    expect((lines[1]!.attributes as Record<string, unknown>).boom).toBe("[Unserializable]");
  });

  it("disables writes for empty dir, empty batches, and after shutdown()", () => {
    const emptyExporter = new FileExporter("   ");
    expect(() =>
      emptyExporter.exportMetrics([{ name: "x", type: "counter", value: 1, timestamp: "" }]),
    ).not.toThrow();

    const exporter = new FileExporter(tempDir);
    exporter.exportMetrics([]);
    exporter.exportLogs([]);
    exporter.exportSpans([]);
    expect(readdirSync(tempDir)).toEqual([]);

    exporter.shutdown();
    exporter.exportMetrics([{ name: "post", type: "counter", value: 1, timestamp: "" }]);
    expect(readdirSync(tempDir)).toEqual([]);
  });
});
