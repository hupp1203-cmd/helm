// packages/telemetry/src/exporters/file.ts

import { appendFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Exporter, MetricEntry, LogEntry, SpanEntry, UsageEntry } from "../types.js";

function sanitizeForJson(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => {
      try {
        return sanitizeForJson(item, seen);
      } catch {
        return "[Unserializable]";
      }
    });
  }

  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    try {
      const prop = (value as Record<string, unknown>)[key];
      if (prop !== undefined) {
        out[key] = sanitizeForJson(prop, seen);
      }
    } catch {
      out[key] = "[Unserializable]";
    }
  }
  return out;
}

function safeSerialize(value: unknown): string | null {
  try {
    const seen = new WeakSet<object>();
    return JSON.stringify(value, (_key, val: unknown) => {
      if (typeof val === "bigint") return val.toString();
      if (val !== null && typeof val === "object") {
        if (seen.has(val)) return "[Circular]";
        seen.add(val);
      }
      return val;
    });
  } catch {
    try {
      return JSON.stringify(sanitizeForJson(value, new WeakSet<object>()));
    } catch {
      return null;
    }
  }
}

/**
 * File exporter — writes telemetry data to JSONL files.
 *
 * File layout:
 *   <dir>/metrics-YYYY-MM-DD.jsonl
 *   <dir>/logs-YYYY-MM-DD.jsonl
 *   <dir>/traces-YYYY-MM-DD.jsonl
 *   <dir>/usage.jsonl
 */
export class FileExporter implements Exporter {
  private dir: string;
  private disabled: boolean;
  private closed = false;

  constructor(dir: string) {
    this.dir = typeof dir === "string" ? dir.trim() : "";
    this.disabled = this.dir.length === 0;
    if (!this.disabled) {
      this.ensureDir();
    }
  }

  private ensureDir(): void {
    if (this.disabled) return;
    try {
      if (!existsSync(this.dir)) {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      }
    } catch {
      // Non-fatal — telemetry dir creation failure shouldn't crash Helm
    }
  }

  private today(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private appendLines(filename: string, lines: string[]): void {
    if (this.closed || this.disabled || lines.length === 0) return;
    const payload = lines.join("\n") + "\n";
    const filePath = join(this.dir, filename);
    try {
      appendFileSync(filePath, payload, { encoding: "utf-8", mode: 0o600 });
    } catch (err) {
      // Directory may have been deleted or wasn't created at construction time — retry once
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        try {
          mkdirSync(this.dir, { recursive: true, mode: 0o700 });
          appendFileSync(filePath, payload, { encoding: "utf-8", mode: 0o600 });
        } catch {
          // Non-fatal — telemetry write failure shouldn't crash Helm
        }
      }
      // Non-fatal — telemetry write failure shouldn't crash Helm
    }
  }

  private serializeBatch(entries: readonly unknown[]): string[] {
    const lines: string[] = [];
    for (const entry of entries) {
      const line = safeSerialize(entry);
      if (line !== null) lines.push(line);
    }
    return lines;
  }

  exportMetrics(entries: MetricEntry[]): void {
    if (this.closed || this.disabled || entries.length === 0) return;
    this.appendLines(`metrics-${this.today()}.jsonl`, this.serializeBatch(entries));
  }

  exportLogs(entries: LogEntry[]): void {
    if (this.closed || this.disabled || entries.length === 0) return;
    this.appendLines(`logs-${this.today()}.jsonl`, this.serializeBatch(entries));
  }

  exportSpans(entries: SpanEntry[]): void {
    if (this.closed || this.disabled || entries.length === 0) return;
    this.appendLines(`traces-${this.today()}.jsonl`, this.serializeBatch(entries));
  }

  /** Write a session usage summary entry. */
  exportUsage(entry: UsageEntry): void {
    if (this.closed || this.disabled) return;
    const line = safeSerialize(entry);
    if (line !== null) this.appendLines("usage.jsonl", [line]);
  }

  flush(): void {
    // File writes are immediate via appendFileSync
  }

  shutdown(): void {
    this.closed = true;
  }
}
