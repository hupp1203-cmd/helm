// packages/telemetry/src/metrics.test.ts

import { describe, it, expect } from "vitest";
import { MetricsCollector } from "./metrics.js";

describe("MetricsCollector", () => {
  it("increments a counter", () => {
    const mc = new MetricsCollector();
    mc.increment("test.counter", 5, { env: "test" });
    const entries = mc.flush();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.name).toBe("test.counter");
    expect(entries[0]!.type).toBe("counter");
    expect(entries[0]!.value).toBe(5);
    expect(entries[0]!.labels).toEqual({ env: "test" });
  });

  it("records a histogram", () => {
    const mc = new MetricsCollector();
    mc.record("test.duration", 123.4);
    const entries = mc.flush();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.type).toBe("histogram");
    expect(entries[0]!.value).toBe(123.4);
  });

  it("flush clears entries", () => {
    const mc = new MetricsCollector();
    mc.increment("a", 1);
    mc.increment("b", 2);
    expect(mc.flush()).toHaveLength(2);
    expect(mc.flush()).toHaveLength(0);
  });

  it("peek returns entries without clearing", () => {
    const mc = new MetricsCollector();
    mc.increment("a", 1);
    expect(mc.peek()).toHaveLength(1);
    expect(mc.peek()).toHaveLength(1);
  });

  it("clear removes entries and resets aggregations", () => {
    const mc = new MetricsCollector();
    mc.increment("a", 1);
    mc.clear();
    expect(mc.peek()).toHaveLength(0);
    expect(mc.snapshot().counters).toHaveLength(0);
  });

  it("validates counter, gauge, and histogram values against NaN, Infinity, and negative counters", () => {
    const mc = new MetricsCollector();
    mc.increment("req", 2);
    mc.increment("req", -5);
    mc.increment("req", Number.NaN);
    mc.increment("req", Number.POSITIVE_INFINITY);
    mc.increment("", 1);

    mc.gauge("temp", -10);
    mc.gauge("temp", 22.5);
    mc.gauge("temp", Number.NaN);
    mc.gauge("temp", Number.NEGATIVE_INFINITY);

    mc.record("lat", 10);
    mc.record("lat", Number.NaN);
    mc.record("lat", Number.POSITIVE_INFINITY);

    const snap = mc.snapshot();
    expect(snap.counters).toEqual([{ name: "req", value: 2 }]);
    expect(snap.gauges).toEqual([{ name: "temp", value: 22.5 }]);
    expect(snap.histograms[0]!.value.count).toBe(1);
    expect(mc.peek()).toHaveLength(4);
  });

  it("computes histogram cumulative inclusive buckets and stats accurately", () => {
    const mc = new MetricsCollector({
      histogramBuckets: [100, 10, 50, 50, Number.NaN, Number.POSITIVE_INFINITY],
    });
    mc.record("dur", 10);
    mc.record("dur", 50);
    mc.record("dur", 101);
    mc.record("dur", 5);

    const [hist] = mc.snapshot().histograms;
    expect(hist!.value).toEqual({
      count: 4,
      sum: 166,
      min: 5,
      max: 101,
      boundaries: [10, 50, 100],
      bucketCounts: [2, 3, 3],
      infCount: 4,
    });
  });

  it("avoids label keying collisions and normalizes label insertion order", () => {
    const mc = new MetricsCollector();
    mc.increment("m", 1, { a: "1,b=2" });
    mc.increment("m", 2, { a: "1", b: "2" });
    mc.increment("m", 3, { b: "2", a: "1" });
    mc.increment("m", 4, { "a=1": "2" });
    mc.increment("m", 5, { a: "1=2" });

    const counters = mc.snapshot().counters;
    expect(counters).toHaveLength(4);
    expect(counters.find((c) => c.labels?.a === "1,b=2")?.value).toBe(1);
    expect(counters.find((c) => c.labels?.a === "1" && c.labels?.b === "2")?.value).toBe(5);
    expect(counters.find((c) => c.labels?.["a=1"] === "2")?.value).toBe(4);
    expect(counters.find((c) => c.labels?.a === "1=2")?.value).toBe(5);
  });

  it("preserves cumulative snapshot across flush(), resets on reset(), and returns defensive clones", () => {
    const mc = new MetricsCollector();
    const labels = { tool: "read" };
    mc.increment("calls", 3, labels);
    labels.tool = "mutated";

    expect(mc.flush()).toHaveLength(1);
    const snap = mc.snapshot();
    expect(snap.counters).toEqual([{ name: "calls", labels: { tool: "read" }, value: 3 }]);

    snap.counters[0]!.value = 999;
    snap.counters[0]!.labels!.tool = "tampered";
    expect(mc.snapshot().counters).toEqual([{ name: "calls", labels: { tool: "read" }, value: 3 }]);

    mc.reset();
    expect(mc.snapshot().counters).toEqual([]);
  });
});
