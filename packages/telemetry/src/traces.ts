// packages/telemetry/src/traces.ts

import type { SpanEntry, TraceparentContext } from "./types.js";

const MAX_COMPLETED_SPANS = 10_000;
const MAX_ACTIVE_SPANS = 1_000;
const COMPACT_THRESHOLD = 1_024;

const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const HEX_BYTE_RE = /^[0-9a-f]{2}$/;
const ALL_ZERO_TRACE_ID = "0".repeat(32);
const ALL_ZERO_SPAN_ID = "0".repeat(16);

/** Validate a W3C Trace Context trace ID (32 lowercase hex chars, not all zeros). */
export function isValidTraceId(traceId: string): boolean {
  return TRACE_ID_RE.test(traceId) && traceId !== ALL_ZERO_TRACE_ID;
}

/** Validate a W3C Trace Context span/parent ID (16 lowercase hex chars, not all zeros). */
export function isValidSpanId(spanId: string): boolean {
  return SPAN_ID_RE.test(spanId) && spanId !== ALL_ZERO_SPAN_ID;
}

/**
 * Format a W3C `traceparent` header (`00-<traceId>-<spanId>-<flags>`).
 * Throws RangeError if traceId, spanId, or traceFlags violate W3C format rules.
 */
export function formatTraceparent(traceId: string, spanId: string, traceFlags = "01"): string {
  if (!isValidTraceId(traceId)) {
    throw new RangeError(`Invalid W3C traceId: ${traceId}`);
  }
  if (!isValidSpanId(spanId)) {
    throw new RangeError(`Invalid W3C spanId: ${spanId}`);
  }
  if (!HEX_BYTE_RE.test(traceFlags)) {
    throw new RangeError(`Invalid W3C traceFlags: ${traceFlags}`);
  }
  return `00-${traceId}-${spanId}-${traceFlags}`;
}

/**
 * Parse and validate a W3C `traceparent` header.
 * Returns null if the header violates W3C Trace Context rules (invalid length,
 * uppercase/non-hex chars, version "ff", all-zero traceId/spanId, or malformed version 00).
 */
export function parseTraceparent(header: string): TraceparentContext | null {
  if (typeof header !== "string") return null;
  const trimmed = header.trim();
  if (!trimmed) return null;

  const parts = trimmed.split("-");
  if (parts.length < 4) return null;

  const [version, traceId, spanId, traceFlags] = parts;
  if (!version || !traceId || !spanId || !traceFlags) return null;
  if (!HEX_BYTE_RE.test(version) || version === "ff") return null;
  if (version === "00" && parts.length !== 4) return null;
  if (!isValidTraceId(traceId)) return null;
  if (!isValidSpanId(spanId)) return null;
  if (!HEX_BYTE_RE.test(traceFlags)) return null;

  const sampled = (Number.parseInt(traceFlags, 16) & 0x01) === 1;
  return { version, traceId, spanId, traceFlags, sampled };
}

interface ActiveSpanRecord {
  span: SpanEntry;
  startMonoMs: number;
}

function cloneSpan(span: SpanEntry): SpanEntry {
  return {
    ...span,
    ...(span.attributes ? { attributes: { ...span.attributes } } : {}),
  };
}

/**
 * In-memory traces collector.
 *
 * Manages span lifecycle: start, end, export.
 * Generates W3C-compatible non-zero trace/span IDs (32-char traceId, 16-char spanId).
 */
export class TracesCollector {
  private completedSpans: SpanEntry[] = [];
  private completedHead = 0;
  private activeSpans: Map<string, ActiveSpanRecord> = new Map();

  /** Generate a random non-zero lowercase hex ID of the requested character length. */
  private generateId(length: number): string {
    const bytes = new Uint8Array(length / 2);
    for (let attempt = 0; attempt < 8; attempt++) {
      crypto.getRandomValues(bytes);
      let nonZero = false;
      for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] !== 0) {
          nonZero = true;
          break;
        }
      }
      if (nonZero) {
        return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      }
    }
    // Fallback if RNG repeatedly produced all zeros
    bytes[bytes.length - 1] = 1;
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  private pushCompleted(span: SpanEntry): void {
    const count = this.completedSpans.length - this.completedHead;
    if (count >= MAX_COMPLETED_SPANS) {
      this.completedHead++;
      if (this.completedHead >= COMPACT_THRESHOLD) {
        this.completedSpans = this.completedSpans.slice(this.completedHead);
        this.completedHead = 0;
      }
    }
    this.completedSpans.push(span);
  }

  /** Start a new span. Returns the W3C trace ID and span ID. */
  startSpan(
    name: string,
    traceId?: string,
    parentSpanId?: string,
    attributes?: Record<string, unknown>,
  ): { traceId: string; spanId: string } {
    const validParentSpanId =
      parentSpanId !== undefined && isValidSpanId(parentSpanId) ? parentSpanId : undefined;

    let effectiveTraceId: string;
    if (traceId !== undefined && isValidTraceId(traceId)) {
      effectiveTraceId = traceId;
    } else if (validParentSpanId !== undefined && this.activeSpans.has(validParentSpanId)) {
      effectiveTraceId = this.activeSpans.get(validParentSpanId)!.span.traceId;
    } else {
      effectiveTraceId = this.generateId(32);
    }

    let spanId = this.generateId(16);
    for (let i = 0; i < 8 && (spanId === validParentSpanId || this.activeSpans.has(spanId)); i++) {
      spanId = this.generateId(16);
    }

    if (this.activeSpans.size >= MAX_ACTIVE_SPANS) {
      const oldestKey = this.activeSpans.keys().next().value;
      if (oldestKey !== undefined) this.activeSpans.delete(oldestKey);
    }

    const span: SpanEntry = {
      name,
      traceId: effectiveTraceId,
      spanId,
      ...(validParentSpanId !== undefined ? { parentSpanId: validParentSpanId } : {}),
      startTime: new Date().toISOString(),
      ...(attributes !== undefined ? { attributes: { ...attributes } } : {}),
    };

    this.activeSpans.set(spanId, { span, startMonoMs: performance.now() });
    return { traceId: effectiveTraceId, spanId };
  }

  /** Start a child span linked to a W3C traceparent header (falls back to a new root trace if invalid). */
  startSpanFromTraceparent(
    name: string,
    traceparent: string,
    attributes?: Record<string, unknown>,
  ): { traceId: string; spanId: string } {
    const ctx = parseTraceparent(traceparent);
    if (ctx) {
      return this.startSpan(name, ctx.traceId, ctx.spanId, attributes);
    }
    return this.startSpan(name, undefined, undefined, attributes);
  }

  /** Format a W3C traceparent header for an active span, or undefined if not active. */
  getTraceparent(spanId: string, sampled = true): string | undefined {
    const active = this.activeSpans.get(spanId);
    if (!active) return undefined;
    return formatTraceparent(active.span.traceId, active.span.spanId, sampled ? "01" : "00");
  }

  /** End a span. Moves it to completed list. Idempotent: double-end is a safe no-op. */
  endSpan(spanId: string, status?: "ok" | "error", errorMessage?: string): void {
    const active = this.activeSpans.get(spanId);
    if (!active) return;

    this.activeSpans.delete(spanId);

    const { span, startMonoMs } = active;
    span.endTime = new Date().toISOString();
    span.durationMs = Math.max(0, Math.round(performance.now() - startMonoMs));
    span.status = status ?? "ok";
    if (errorMessage !== undefined) {
      span.errorMessage = errorMessage;
    }

    this.pushCompleted(span);
  }

  /** End all currently active (unclosed) spans. Returns the number of spans ended. */
  endAllActive(status: "ok" | "error" = "error", errorMessage = "Span not ended before shutdown"): number {
    const ids = [...this.activeSpans.keys()];
    for (const id of ids) {
      this.endSpan(id, status, errorMessage);
    }
    return ids.length;
  }

  /** Number of currently active (unclosed) spans. */
  getActiveSpanCount(): number {
    return this.activeSpans.size;
  }

  /** Get and flush all completed spans. */
  flush(): SpanEntry[] {
    const spans =
      this.completedHead === 0
        ? this.completedSpans
        : this.completedSpans.slice(this.completedHead);
    this.completedSpans = [];
    this.completedHead = 0;
    return spans;
  }

  /** Peek at completed spans (cloned to prevent external mutation). */
  peek(): SpanEntry[] {
    const result: SpanEntry[] = [];
    for (let i = this.completedHead; i < this.completedSpans.length; i++) {
      result.push(cloneSpan(this.completedSpans[i]!));
    }
    return result;
  }

  /** Clear all completed and active spans. */
  clear(): void {
    this.completedSpans = [];
    this.completedHead = 0;
    this.activeSpans.clear();
  }
}
