// packages/telemetry/src/exporters/console.ts

import type { Exporter, MetricEntry, LogEntry, SpanEntry } from "../types.js";

function safeJson(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_key, val: unknown) => {
      if (typeof val === "bigint") return val.toString();
      if (val !== null && typeof val === "object") {
        if (seen.has(val)) return "[Circular]";
        seen.add(val);
      }
      return val;
    });
  } catch {
    return '"[Unserializable]"';
  }
}

/**
 * Console exporter — writes telemetry data to stderr.
 * Useful for development and debugging.
 * All operations are non-fatal and never throw.
 */
export class ConsoleExporter implements Exporter {
  private closed = false;

  constructor(private prefix = "[telemetry]") {}

  private writeLine(line: string): void {
    if (this.closed) return;
    try {
      process.stderr.write(line);
    } catch {
      // Non-fatal — broken stderr stream must never crash Helm
    }
  }

  exportMetrics(entries: MetricEntry[]): void {
    if (this.closed) return;
    for (const entry of entries) {
      const labels =
        entry.labels && Object.keys(entry.labels).length > 0
          ? ` ${safeJson(entry.labels)}`
          : "";
      this.writeLine(`${this.prefix} metric ${entry.name}=${entry.value}${labels}\n`);
    }
  }

  exportLogs(entries: LogEntry[]): void {
    if (this.closed) return;
    for (const entry of entries) {
      const attrs =
        entry.attributes && Object.keys(entry.attributes).length > 0
          ? ` ${safeJson(entry.attributes)}`
          : "";
      const msg = entry.message ? ` — ${entry.message}` : "";
      this.writeLine(`${this.prefix} ${entry.level} [${entry.event}]${msg}${attrs}\n`);
    }
  }

  exportSpans(entries: SpanEntry[]): void {
    if (this.closed) return;
    for (const span of entries) {
      const dur = span.durationMs !== undefined ? ` ${span.durationMs}ms` : "";
      const status = span.status === "error" ? ` error${span.errorMessage ? `(${span.errorMessage})` : ""}` : "";
      this.writeLine(`${this.prefix} span ${span.name} [${span.traceId}/${span.spanId}]${dur}${status}\n`);
    }
  }

  flush(): void {
    // Console output is immediate, nothing to flush
  }

  shutdown(): void {
    this.closed = true;
  }
}
