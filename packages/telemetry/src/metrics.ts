// packages/telemetry/src/metrics.ts

import type {
  MetricEntry,
  HistogramAggregation,
  MetricsSnapshot,
} from "./types.js";

const MAX_BUFFER_SIZE = 10_000;
const COMPACT_THRESHOLD = 1_024;
const DEFAULT_HISTOGRAM_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

export interface MetricsCollectorOptions {
  /** Custom histogram bucket upper bounds (sorted & deduplicated finite numbers). */
  histogramBuckets?: number[];
}

function normalizeLabels(labels?: Record<string, string>): Record<string, string> | undefined {
  if (!labels) return undefined;
  const keys = Object.keys(labels);
  if (keys.length === 0) return undefined;
  const copy: Record<string, string> = {};
  for (const key of keys) {
    const val = labels[key];
    if (val !== undefined) {
      copy[key] = String(val);
    }
  }
  return Object.keys(copy).length > 0 ? copy : undefined;
}

/**
 * Collision-free, insertion-order-independent canonical series key.
 * JSON encoding guarantees delimiter characters (`,`, `=`, `:`, `\0`) in keys
 * or values cannot collide across distinct label sets.
 */
function canonicalSeriesKey(name: string, labels?: Record<string, string>): string {
  if (!labels) return JSON.stringify([name]);
  const sortedEntries = Object.entries(labels).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return JSON.stringify([name, ...sortedEntries]);
}

function sanitizeBuckets(buckets?: number[]): number[] {
  if (!buckets) return [...DEFAULT_HISTOGRAM_BUCKETS];
  const uniqueFinite = [...new Set(buckets.filter((b) => typeof b === "number" && Number.isFinite(b)))];
  uniqueFinite.sort((a, b) => a - b);
  return uniqueFinite;
}

function cloneEntry(entry: MetricEntry): MetricEntry {
  return {
    ...entry,
    ...(entry.labels ? { labels: { ...entry.labels } } : {}),
  };
}

interface CounterSeries {
  name: string;
  labels?: Record<string, string>;
  value: number;
}

interface GaugeSeries {
  name: string;
  labels?: Record<string, string>;
  value: number;
}

interface HistogramSeries {
  name: string;
  labels?: Record<string, string>;
  count: number;
  sum: number;
  min: number;
  max: number;
  boundaries: number[];
  bucketCounts: number[];
  infCount: number;
}

/**
 * In-memory metrics collector.
 *
 * Collects counter, gauge, and histogram metrics, storing both individual entries
 * for periodic export and collision-free in-memory aggregations for snapshotting.
 */
export class MetricsCollector {
  private entries: MetricEntry[] = [];
  private head = 0;
  private readonly histogramBoundaries: number[];
  private counters = new Map<string, CounterSeries>();
  private gauges = new Map<string, GaugeSeries>();
  private histograms = new Map<string, HistogramSeries>();

  constructor(options?: MetricsCollectorOptions) {
    this.histogramBoundaries = sanitizeBuckets(options?.histogramBuckets);
  }

  private push(entry: MetricEntry): void {
    const count = this.entries.length - this.head;
    if (count >= MAX_BUFFER_SIZE) {
      this.head++;
      if (this.head >= COMPACT_THRESHOLD) {
        this.entries = this.entries.slice(this.head);
        this.head = 0;
      }
    }
    this.entries.push(entry);
  }

  /**
   * Increment a counter metric.
   * Rejects empty names, non-finite values (NaN/Infinity), and negative increments.
   */
  increment(name: string, value = 1, labels?: Record<string, string>): void {
    if (!name || !Number.isFinite(value) || value < 0) return;
    const cleanLabels = normalizeLabels(labels);
    const key = canonicalSeriesKey(name, cleanLabels);

    const existing = this.counters.get(key);
    if (existing) {
      existing.value += value;
    } else {
      this.counters.set(key, { name, labels: cleanLabels, value });
    }

    this.push({
      name,
      type: "counter",
      value,
      ...(cleanLabels ? { labels: { ...cleanLabels } } : {}),
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Set a gauge metric to a point-in-time value (negative, zero, or positive).
   * Rejects empty names and non-finite values (NaN/Infinity).
   */
  gauge(name: string, value: number, labels?: Record<string, string>): void {
    if (!name || !Number.isFinite(value)) return;
    const cleanLabels = normalizeLabels(labels);
    const key = canonicalSeriesKey(name, cleanLabels);

    const existing = this.gauges.get(key);
    if (existing) {
      existing.value = value;
    } else {
      this.gauges.set(key, { name, labels: cleanLabels, value });
    }

    this.push({
      name,
      type: "gauge",
      value,
      ...(cleanLabels ? { labels: { ...cleanLabels } } : {}),
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Record a histogram observation (e.g. duration).
   * Rejects empty names and non-finite values (NaN/Infinity).
   */
  record(name: string, value: number, labels?: Record<string, string>): void {
    if (!name || !Number.isFinite(value)) return;
    const cleanLabels = normalizeLabels(labels);
    const key = canonicalSeriesKey(name, cleanLabels);

    let series = this.histograms.get(key);
    if (!series) {
      series = {
        name,
        labels: cleanLabels,
        count: 0,
        sum: 0,
        min: value,
        max: value,
        boundaries: [...this.histogramBoundaries],
        bucketCounts: new Array<number>(this.histogramBoundaries.length).fill(0),
        infCount: 0,
      };
      this.histograms.set(key, series);
    }

    series.count++;
    series.sum += value;
    if (value < series.min) series.min = value;
    if (value > series.max) series.max = value;
    series.infCount++;
    for (let i = 0; i < series.boundaries.length; i++) {
      if (value <= series.boundaries[i]!) {
        series.bucketCounts[i]!++;
      }
    }

    this.push({
      name,
      type: "histogram",
      value,
      ...(cleanLabels ? { labels: { ...cleanLabels } } : {}),
      timestamp: new Date().toISOString(),
    });
  }

  /** Return a deep-cloned point-in-time snapshot of aggregated counters, gauges, and histograms. */
  snapshot(): MetricsSnapshot {
    return {
      counters: Array.from(this.counters.values(), (c) => ({
        name: c.name,
        ...(c.labels ? { labels: { ...c.labels } } : {}),
        value: c.value,
      })),
      gauges: Array.from(this.gauges.values(), (g) => ({
        name: g.name,
        ...(g.labels ? { labels: { ...g.labels } } : {}),
        value: g.value,
      })),
      histograms: Array.from(this.histograms.values(), (h) => ({
        name: h.name,
        ...(h.labels ? { labels: { ...h.labels } } : {}),
        value: {
          count: h.count,
          sum: h.sum,
          min: h.min,
          max: h.max,
          boundaries: [...h.boundaries],
          bucketCounts: [...h.bucketCounts],
          infCount: h.infCount,
        } satisfies HistogramAggregation,
      })),
    };
  }

  /** Get and flush all pending raw entries for export (preserves cumulative aggregations). */
  flush(): MetricEntry[] {
    const entries = this.head === 0 ? this.entries : this.entries.slice(this.head);
    this.entries = [];
    this.head = 0;
    return entries;
  }

  /** Peek at pending entries without flushing (cloned to prevent external mutation). */
  peek(): MetricEntry[] {
    const result: MetricEntry[] = [];
    for (let i = this.head; i < this.entries.length; i++) {
      result.push(cloneEntry(this.entries[i]!));
    }
    return result;
  }

  /** Clear all pending entries and reset aggregated metrics. */
  clear(): void {
    this.reset();
  }

  /** Reset both pending entries and all aggregated counters, gauges, and histograms. */
  reset(): void {
    this.entries = [];
    this.head = 0;
    this.counters.clear();
    this.gauges.clear();
    this.histograms.clear();
  }
}
