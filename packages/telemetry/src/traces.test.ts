// packages/telemetry/src/traces.test.ts

import { describe, it, expect, vi } from "vitest";
import {
  TracesCollector,
  isValidTraceId,
  isValidSpanId,
  formatTraceparent,
  parseTraceparent,
} from "./traces.js";

describe("TracesCollector", () => {
  it("starts and ends a span", () => {
    const tc = new TracesCollector();
    const { traceId, spanId } = tc.startSpan("test-span");
    expect(isValidTraceId(traceId)).toBe(true);
    expect(isValidSpanId(spanId)).toBe(true);

    tc.endSpan(spanId, "ok");
    const spans = tc.flush();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe("test-span");
    expect(spans[0]!.traceId).toBe(traceId);
    expect(spans[0]!.spanId).toBe(spanId);
    expect(spans[0]!.status).toBe("ok");
    expect(spans[0]!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("creates parent-child spans and inherits traceId from active parent when omitted", () => {
    const tc = new TracesCollector();
    const parent = tc.startSpan("parent");
    const child = tc.startSpan("child", undefined, parent.spanId);

    expect(child.traceId).toBe(parent.traceId);
    expect(child.spanId).not.toBe(parent.spanId);

    tc.endSpan(child.spanId);
    tc.endSpan(parent.spanId);

    const spans = tc.flush();
    const childSpan = spans.find((s) => s.name === "child");
    const parentSpan = spans.find((s) => s.name === "parent");
    expect(childSpan!.parentSpanId).toBe(parent.spanId);
    expect(childSpan!.traceId).toBe(parent.traceId);
    expect(parentSpan!.parentSpanId).toBeUndefined();
  });

  it("records error status", () => {
    const tc = new TracesCollector();
    const { spanId } = tc.startSpan("failing");
    tc.endSpan(spanId, "error", "something broke");

    const spans = tc.flush();
    expect(spans[0]!.status).toBe("error");
    expect(spans[0]!.errorMessage).toBe("something broke");
  });

  it("protects against double-ending a span", () => {
    const tc = new TracesCollector();
    const { spanId } = tc.startSpan("once");
    tc.endSpan(spanId, "ok");
    tc.endSpan(spanId, "error", "should be ignored");

    const spans = tc.flush();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.status).toBe("ok");
    expect(spans[0]!.errorMessage).toBeUndefined();
  });

  it("tracks and finalizes unclosed active spans via endAllActive", () => {
    const tc = new TracesCollector();
    tc.startSpan("leaked-1");
    tc.startSpan("leaked-2");
    expect(tc.getActiveSpanCount()).toBe(2);
    expect(tc.peek()).toHaveLength(0);

    const ended = tc.endAllActive("error", "forced close");
    expect(ended).toBe(2);
    expect(tc.getActiveSpanCount()).toBe(0);

    const spans = tc.flush();
    expect(spans).toHaveLength(2);
    expect(spans.every((s) => s.status === "error" && s.errorMessage === "forced close")).toBe(true);
  });

  it("guarantees non-zero W3C traceId and spanId even under zeroed RNG and rejects invalid caller IDs", () => {
    const spy = vi.spyOn(crypto, "getRandomValues").mockImplementation((arr) => {
      if (arr instanceof Uint8Array) arr.fill(0);
      return arr;
    });
    try {
      const tc = new TracesCollector();
      const { traceId, spanId } = tc.startSpan("zero-rng");
      expect(isValidTraceId(traceId)).toBe(true);
      expect(isValidSpanId(spanId)).toBe(true);
      expect(traceId).not.toBe("0".repeat(32));
      expect(spanId).not.toBe("0".repeat(16));
    } finally {
      spy.mockRestore();
    }

    const tc = new TracesCollector();
    const s = tc.startSpan("bad-ids", "0".repeat(32), "not-valid-span");
    expect(isValidTraceId(s.traceId)).toBe(true);
    tc.endSpan(s.spanId);
    const [span] = tc.flush();
    expect(span!.parentSpanId).toBeUndefined();
  });

  it("formats and validates W3C traceparent headers strictly", () => {
    const tc = new TracesCollector();
    const parent = tc.startSpan("root");
    const header = tc.getTraceparent(parent.spanId, true);
    expect(header).toBe(`00-${parent.traceId}-${parent.spanId}-01`);
    expect(tc.getTraceparent(parent.spanId, false)).toBe(`00-${parent.traceId}-${parent.spanId}-00`);

    const parsed = parseTraceparent(header!);
    expect(parsed).toEqual({
      version: "00",
      traceId: parent.traceId,
      spanId: parent.spanId,
      traceFlags: "01",
      sampled: true,
    });

    const child = tc.startSpanFromTraceparent("child", header!);
    expect(child.traceId).toBe(parent.traceId);
    tc.endSpan(child.spanId);
    const [childSpan] = tc.flush();
    expect(childSpan!.parentSpanId).toBe(parent.spanId);

    // Valid future version with extra fields
    const future = parseTraceparent(`01-${"a".repeat(32)}-${"b".repeat(16)}-00-extra`);
    expect(future?.version).toBe("01");
    expect(future?.sampled).toBe(false);

    // Invalid traceparent cases
    expect(parseTraceparent("")).toBeNull();
    expect(parseTraceparent(`ff-${"a".repeat(32)}-${"b".repeat(16)}-01`)).toBeNull(); // version ff invalid
    expect(parseTraceparent(`00-${"0".repeat(32)}-${"b".repeat(16)}-01`)).toBeNull(); // all-zero traceId
    expect(parseTraceparent(`00-${"a".repeat(32)}-${"0".repeat(16)}-01`)).toBeNull(); // all-zero spanId
    expect(parseTraceparent(`00-${"A".repeat(32)}-${"b".repeat(16)}-01`)).toBeNull(); // uppercase invalid
    expect(parseTraceparent(`00-${"a".repeat(32)}-${"b".repeat(16)}-01-extra`)).toBeNull(); // v00 extra fields
    expect(parseTraceparent(`00-${"a".repeat(31)}-${"b".repeat(16)}-01`)).toBeNull(); // short traceId

    expect(() => formatTraceparent("0".repeat(32), "b".repeat(16))).toThrow(RangeError);
    expect(() => formatTraceparent("a".repeat(32), "0".repeat(16))).toThrow(RangeError);
    expect(() => formatTraceparent("a".repeat(32), "b".repeat(16), "zz")).toThrow(RangeError);
  });

  it("ignores unknown span IDs and returns defensive clones on peek", () => {
    const tc = new TracesCollector();
    tc.endSpan("nonexistent");
    expect(tc.flush()).toHaveLength(0);

    const attrs = { key: "v1" };
    const { spanId } = tc.startSpan("cloned", undefined, undefined, attrs);
    attrs.key = "mutated";
    tc.endSpan(spanId);

    const peeked = tc.peek();
    expect(peeked[0]!.attributes).toEqual({ key: "v1" });
    peeked[0]!.attributes!.key = "tampered";
    expect(tc.flush()[0]!.attributes).toEqual({ key: "v1" });
  });

  it("flush clears spans", () => {
    const tc = new TracesCollector();
    const { spanId } = tc.startSpan("a");
    tc.endSpan(spanId);
    expect(tc.flush()).toHaveLength(1);
    expect(tc.flush()).toHaveLength(0);
  });
});
