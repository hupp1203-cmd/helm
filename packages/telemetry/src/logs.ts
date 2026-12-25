// packages/telemetry/src/logs.ts

import type { LogEntry, LogLevel } from "./types.js";

const MAX_BUFFER_SIZE = 10_000;
const COMPACT_THRESHOLD = 1_024;

function cloneLogEntry(entry: LogEntry): LogEntry {
  return {
    ...entry,
    ...(entry.attributes ? { attributes: { ...entry.attributes } } : {}),
  };
}

/**
 * In-memory logs collector.
 *
 * Collects log entries at various levels.
 * Exporters flush entries periodically.
 */
export class LogsCollector {
  private entries: LogEntry[] = [];
  private head = 0;
  private verbose: boolean;

  constructor(verbose = false) {
    this.verbose = verbose;
  }

  /** Log a debug message. Only recorded in verbose mode. */
  debug(event: string, message?: string, attributes?: Record<string, unknown>): void {
    if (!this.verbose) return;
    this.append("debug", event, message, attributes);
  }

  /** Log an info message. */
  info(event: string, message?: string, attributes?: Record<string, unknown>): void {
    this.append("info", event, message, attributes);
  }

  /** Log a warning. */
  warn(event: string, message?: string, attributes?: Record<string, unknown>): void {
    this.append("warn", event, message, attributes);
  }

  /** Log an error. */
  error(event: string, message?: string, attributes?: Record<string, unknown>): void {
    this.append("error", event, message, attributes);
  }

  private append(level: LogLevel, event: string, message?: string, attributes?: Record<string, unknown>): void {
    const count = this.entries.length - this.head;
    if (count >= MAX_BUFFER_SIZE) {
      this.head++;
      if (this.head >= COMPACT_THRESHOLD) {
        this.entries = this.entries.slice(this.head);
        this.head = 0;
      }
    }
    this.entries.push({
      level,
      event,
      ...(message !== undefined ? { message } : {}),
      ...(attributes !== undefined ? { attributes: { ...attributes } } : {}),
      timestamp: new Date().toISOString(),
    });
  }

  /** Get and flush all pending entries. */
  flush(): LogEntry[] {
    const entries = this.head === 0 ? this.entries : this.entries.slice(this.head);
    this.entries = [];
    this.head = 0;
    return entries;
  }

  /** Peek at pending entries (cloned to prevent external mutation). */
  peek(): LogEntry[] {
    const result: LogEntry[] = [];
    for (let i = this.head; i < this.entries.length; i++) {
      result.push(cloneLogEntry(this.entries[i]!));
    }
    return result;
  }

  /** Clear all entries. */
  clear(): void {
    this.entries = [];
    this.head = 0;
  }
}
