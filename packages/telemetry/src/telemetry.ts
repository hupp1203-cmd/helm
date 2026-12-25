// packages/telemetry/src/telemetry.ts

import type { TelemetryConfig, Exporter, UsageEntry } from "./types.js";
import { MetricsCollector } from "./metrics.js";
import { LogsCollector } from "./logs.js";
import { TracesCollector } from "./traces.js";
import { ConsoleExporter } from "./exporters/console.js";
import { FileExporter } from "./exporters/file.js";
import { NoopExporter } from "./exporters/noop.js";
import { loadTelemetryConfig } from "./config.js";

/**
 * TelemetryManager — the main orchestrator for observability.
 *
 * Coordinates metrics, logs, and traces collection and export.
 * All operations are non-blocking and never throw.
 */
export class TelemetryManager {
  readonly config: TelemetryConfig;
  readonly metrics: MetricsCollector;
  readonly logs: LogsCollector;
  readonly traces: TracesCollector;
  private metricsExporter: Exporter;
  private logsExporter: Exporter;
  private tracesExporter: Exporter;
  private fileExporter?: FileExporter;
  private sessionActive = false;
  private isShutdown = false;
  private sessionStartTime?: string;
  private sessionStartMonoMs?: number;
  private sessionId?: string;
  private sessionModel?: string;
  private sessionProvider?: string;
  private sessionStats = {
    tokenInput: 0,
    tokenOutput: 0,
    toolCalls: 0,
    toolErrors: 0,
    apiRequests: 0,
    hookExecutions: 0,
  };

  constructor(config?: TelemetryConfig) {
    this.config = config ? { ...config } : loadTelemetryConfig();
    this.metrics = new MetricsCollector();
    this.logs = new LogsCollector(this.config.verbose);
    this.traces = new TracesCollector();

    const noop = new NoopExporter();
    if (!this.config.enabled) {
      this.metricsExporter = noop;
      this.logsExporter = noop;
      this.tracesExporter = noop;
      return;
    }

    // Share single FileExporter / ConsoleExporter instances across signals
    const needsFile =
      this.config.metricsExporter === "file" ||
      this.config.logsExporter === "file" ||
      this.config.tracesExporter === "file";
    if (needsFile) {
      this.fileExporter = new FileExporter(this.config.fileExportDir);
    }

    const needsConsole =
      this.config.metricsExporter === "console" ||
      this.config.logsExporter === "console" ||
      this.config.tracesExporter === "console";
    const consoleExporter = needsConsole ? new ConsoleExporter() : undefined;

    this.metricsExporter = createExporter(this.config.metricsExporter, this.fileExporter, consoleExporter, noop);
    this.logsExporter = createExporter(this.config.logsExporter, this.fileExporter, consoleExporter, noop);
    this.tracesExporter = createExporter(this.config.tracesExporter, this.fileExporter, consoleExporter, noop);
  }

  /** Start a session — records start time, model/provider, and session ID. */
  startSession(sessionId: string, model?: string, provider?: string): void {
    if (this.isShutdown) return;
    this.sessionId = sessionId;
    this.sessionModel = model;
    this.sessionProvider = provider;
    this.sessionStartTime = new Date().toISOString();
    this.sessionStartMonoMs = performance.now();
    this.sessionActive = true;
    this.sessionStats = {
      tokenInput: 0,
      tokenOutput: 0,
      toolCalls: 0,
      toolErrors: 0,
      apiRequests: 0,
      hookExecutions: 0,
    };
    if (!this.config.enabled) return;
    this.metrics.increment("helm.session.count", 1, { model: model ?? "unknown", provider: provider ?? "unknown" });
    this.logs.info("session:start", `Session ${sessionId} started`, { model, provider });
  }

  /** End a session — records duration and exports accumulated usage summary. Idempotent per session. */
  endSession(): void {
    if (!this.config.enabled || this.isShutdown || !this.sessionActive) return;
    this.sessionActive = false;

    const endTime = new Date().toISOString();
    if (this.sessionStartMonoMs !== undefined) {
      const durationMs = Math.max(0, Math.round(performance.now() - this.sessionStartMonoMs));
      this.metrics.record("helm.session.duration", durationMs);
    } else if (this.sessionStartTime) {
      const durationMs = Math.max(0, new Date(endTime).getTime() - new Date(this.sessionStartTime).getTime());
      this.metrics.record("helm.session.duration", durationMs);
    }
    this.logs.info("session:end", `Session ${this.sessionId ?? "unknown"} ended`);

    this.exportUsage(endTime);
    this.flush();
  }

  /** Record an API request. Ignores non-finite or negative numeric values. */
  recordApiRequest(durationMs: number, tokenInput?: number, tokenOutput?: number, model?: string): void {
    if (!this.config.enabled || this.isShutdown) return;
    const labels = { model: model ?? "unknown" };
    this.sessionStats.apiRequests++;
    this.metrics.increment("helm.api.request.count", 1, labels);
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      this.metrics.record("helm.api.request.duration", durationMs, labels);
    }
    if (tokenInput !== undefined && Number.isFinite(tokenInput) && tokenInput >= 0) {
      this.sessionStats.tokenInput += tokenInput;
      this.metrics.increment("helm.api.token.input", tokenInput, labels);
    }
    if (tokenOutput !== undefined && Number.isFinite(tokenOutput) && tokenOutput >= 0) {
      this.sessionStats.tokenOutput += tokenOutput;
      this.metrics.increment("helm.api.token.output", tokenOutput, labels);
    }
  }

  /** Record a tool call. Ignores non-finite or negative duration values. */
  recordToolCall(toolName: string, durationMs: number, isError = false): void {
    if (!this.config.enabled || this.isShutdown) return;
    this.sessionStats.toolCalls++;
    this.metrics.increment("helm.tool.call.count", 1, { tool: toolName });
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      this.metrics.record("helm.tool.call.duration", durationMs, { tool: toolName });
    }
    if (isError) {
      this.sessionStats.toolErrors++;
      this.metrics.increment("helm.tool.call.error", 1, { tool: toolName });
    }
  }

  /** Record a hook execution. */
  recordHookExecute(hookEvent: string, durationMs: number): void {
    if (!this.config.enabled || this.isShutdown) return;
    const safeDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    this.sessionStats.hookExecutions++;
    this.metrics.increment("helm.hook.execute.count", 1, { event: hookEvent });
    this.logs.debug("hook:execute", `Hook ${hookEvent} executed`, { durationMs: safeDuration });
  }

  /** Flush all pending data to exporters (each exporter is error-isolated). */
  flush(): void {
    if (!this.config.enabled || this.isShutdown) return;

    try {
      const metrics = this.metrics.flush();
      if (metrics.length > 0) this.metricsExporter.exportMetrics(metrics);
    } catch {
      // Non-fatal — isolated from logs/traces export
    }

    try {
      const logs = this.logs.flush();
      if (logs.length > 0) this.logsExporter.exportLogs(logs);
    } catch {
      // Non-fatal — isolated from metrics/traces export
    }

    try {
      const spans = this.traces.flush();
      if (spans.length > 0) this.tracesExporter.exportSpans(spans);
    } catch {
      // Non-fatal — isolated from metrics/logs export
    }

    const seen = new Set<Exporter>();
    for (const exp of [this.metricsExporter, this.logsExporter, this.tracesExporter, this.fileExporter]) {
      if (exp && !seen.has(exp)) {
        seen.add(exp);
        try {
          exp.flush();
        } catch {
          // Telemetry export failure must never crash Helm
        }
      }
    }
  }

  /** Shutdown — finalize unclosed spans, flush remaining data, and clean up each exporter once. */
  shutdown(): void {
    if (this.isShutdown) return;

    if (this.config.enabled) {
      this.traces.endAllActive("error", "Span unclosed at shutdown");
      this.flush();
    }

    this.isShutdown = true;
    this.sessionActive = false;

    const seen = new Set<Exporter>();
    for (const exp of [this.metricsExporter, this.logsExporter, this.tracesExporter, this.fileExporter]) {
      if (exp && !seen.has(exp)) {
        seen.add(exp);
        try {
          exp.shutdown();
        } catch {
          // Non-fatal
        }
      }
    }
  }

  /** Export accumulated session usage summary to usage.jsonl. */
  private exportUsage(endTime: string): void {
    if (!this.fileExporter || !this.sessionId || !this.sessionStartTime) return;

    const entry: UsageEntry = {
      session_id: this.sessionId,
      start_time: this.sessionStartTime,
      end_time: endTime,
      ...(this.sessionModel !== undefined ? { model: this.sessionModel } : {}),
      ...(this.sessionProvider !== undefined ? { provider: this.sessionProvider } : {}),
      token_input: this.sessionStats.tokenInput,
      token_output: this.sessionStats.tokenOutput,
      tool_calls: this.sessionStats.toolCalls,
      tool_errors: this.sessionStats.toolErrors,
      api_requests: this.sessionStats.apiRequests,
      hook_executions: this.sessionStats.hookExecutions,
    };

    try {
      this.fileExporter.exportUsage(entry);
    } catch {
      // Non-fatal
    }
  }
}

/** Create or reuse an exporter based on type string. */
function createExporter(
  type: string,
  fileExporter: FileExporter | undefined,
  consoleExporter: ConsoleExporter | undefined,
  noopExporter: NoopExporter,
): Exporter {
  switch (type) {
    case "console":
      return consoleExporter ?? new ConsoleExporter();
    case "file":
      return fileExporter ?? noopExporter;
    default:
      return noopExporter;
  }
}
