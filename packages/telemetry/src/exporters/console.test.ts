// packages/telemetry/src/exporters/console.test.ts

import { describe, it, expect, vi } from "vitest";
import { ConsoleExporter } from "./console.js";

describe("ConsoleExporter", () => {
  it("writes metrics to stderr", () => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exporter = new ConsoleExporter();
    exporter.exportMetrics([
      { name: "test.counter", type: "counter", value: 5, timestamp: "2026-01-01T00:00:00Z" },
    ]);
    expect(spy).toHaveBeenCalled();
    const output = spy.mock.calls[0]![0] as string;
    expect(output).toContain("test.counter=5");
    spy.mockRestore();
  });

  it("writes logs to stderr", () => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exporter = new ConsoleExporter();
    exporter.exportLogs([
      { level: "info", event: "test:event", message: "hello", timestamp: "2026-01-01T00:00:00Z" },
    ]);
    expect(spy).toHaveBeenCalled();
    const output = spy.mock.calls[0]![0] as string;
    expect(output).toContain("info");
    expect(output).toContain("test:event");
    spy.mockRestore();
  });

  it("writes spans to stderr", () => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exporter = new ConsoleExporter();
    exporter.exportSpans([
      { name: "test-span", traceId: "abc", spanId: "def", startTime: "2026-01-01T00:00:00Z", durationMs: 42 },
    ]);
    expect(spy).toHaveBeenCalled();
    const output = spy.mock.calls[0]![0] as string;
    expect(output).toContain("test-span");
    expect(output).toContain("42ms");
    spy.mockRestore();
  });

  it("flush and shutdown are no-ops and shutdown stops further writes", () => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exporter = new ConsoleExporter();
    exporter.flush();
    exporter.shutdown();
    exporter.exportMetrics([{ name: "after.shutdown", type: "counter", value: 1, timestamp: "" }]);
    exporter.exportLogs([{ level: "info", event: "after", timestamp: "" }]);
    exporter.exportSpans([{ name: "after", traceId: "a", spanId: "b", startTime: "" }]);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("handles circular references, BigInt, and throwing toJSON without throwing", () => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exporter = new ConsoleExporter();
    const circular: Record<string, unknown> = { big: BigInt(99) };
    circular.self = circular;
    const throwing = {
      toJSON() {
        throw new Error("boom");
      },
    };

    expect(() =>
      exporter.exportLogs([
        { level: "info", event: "circ", attributes: circular, timestamp: "" },
        { level: "error", event: "throw", attributes: { bad: throwing }, timestamp: "" },
      ]),
    ).not.toThrow();

    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0]![0] as string).toContain("[Circular]");
    expect(spy.mock.calls[0]![0] as string).toContain("99");
    expect(spy.mock.calls[1]![0] as string).toContain("[Unserializable]");
    spy.mockRestore();
  });

  it("swallows stderr write errors non-fatally", () => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => {
      throw new Error("EPIPE");
    });
    const exporter = new ConsoleExporter();
    expect(() =>
      exporter.exportMetrics([{ name: "x", type: "counter", value: 1, timestamp: "" }]),
    ).not.toThrow();
    spy.mockRestore();
  });
});
