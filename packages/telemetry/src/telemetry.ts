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
  private sessionStartTime?: string;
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
    this.config = config ?? loadTelemetryConfig();
    this.metrics = new MetricsCollector();
    this.logs = new LogsCollector(this.config.verbose);
    this.traces = new TracesCollector();

    if (!this.config.enabled) {
      const noop = new NoopExporter();
      this.metricsExporter = noop;
      this.logsExporter = noop;
      this.tracesExporter = noop;
      return;
    }

    // Share a single FileExporter instance across all file outputs
    const needsFile =
      this.config.metricsExporter === "file" ||
      this.config.logsExporter === "file" ||
      this.config.tracesExporter === "file";
    if (needsFile) {
      this.fileExporter = new FileExporter(this.config.fileExportDir);
    }

    this.metricsExporter = createExporter(this.config.metricsExporter, this.fileExporter);
    this.logsExporter = createExporter(this.config.logsExporter, this.fileExporter);
    this.tracesExporter = createExporter(this.config.tracesExporter, this.fileExporter);
  }

  /** Start a session — records start time, model/provider, and session ID. */
  startSession(sessionId: string, model?: string, provider?: string): void {
    this.sessionId = sessionId;
    this.sessionModel = model;
    this.sessionProvider = provider;
    this.sessionStartTime = new Date().toISOString();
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

  /** End a session — records duration and exports accumulated usage summary. */
  endSession(): void {
    if (!this.config.enabled) return;
    const endTime = new Date().toISOString();
    if (this.sessionStartTime) {
      const durationMs = Math.max(0, new Date(endTime).getTime() - new Date(this.sessionStartTime).getTime());
      this.metrics.record("helm.session.duration", durationMs);
    }
    this.logs.info("session:end", `Session ${this.sessionId} ended`);

    this.exportUsage(endTime);
    this.flush();
  }

  /** Record an API request. */
  recordApiRequest(durationMs: number, tokenInput?: number, tokenOutput?: number, model?: string): void {
    if (!this.config.enabled) return;
    this.sessionStats.apiRequests++;
    this.metrics.increment("helm.api.request.count", 1, { model: model ?? "unknown" });
    this.metrics.record("helm.api.request.duration", durationMs, { model: model ?? "unknown" });
    if (tokenInput !== undefined) {
      this.sessionStats.tokenInput += tokenInput;
      this.metrics.increment("helm.api.token.input", tokenInput, { model: model ?? "unknown" });
    }
    if (tokenOutput !== undefined) {
      this.sessionStats.tokenOutput += tokenOutput;
      this.metrics.increment("helm.api.token.output", tokenOutput, { model: model ?? "unknown" });
    }
  }

  /** Record a tool call. */
  recordToolCall(toolName: string, durationMs: number, isError = false): void {
    if (!this.config.enabled) return;
    this.sessionStats.toolCalls++;
    this.metrics.increment("helm.tool.call.count", 1, { tool: toolName });
    this.metrics.record("helm.tool.call.duration", durationMs, { tool: toolName });
    if (isError) {
      this.sessionStats.toolErrors++;
      this.metrics.increment("helm.tool.call.error", 1, { tool: toolName });
    }
  }

  /** Record a hook execution. */
  recordHookExecute(hookEvent: string, durationMs: number): void {
    if (!this.config.enabled) return;
    this.sessionStats.hookExecutions++;
    this.metrics.increment("helm.hook.execute.count", 1, { event: hookEvent });
    this.logs.debug("hook:execute", `Hook ${hookEvent} executed`, { durationMs });
  }

  /** Flush all pending data to exporters. */
  flush(): void {
    if (!this.config.enabled) return;
    try {
      const metrics = this.metrics.flush();
      if (metrics.length > 0) this.metricsExporter.exportMetrics(metrics);

      const logs = this.logs.flush();
      if (logs.length > 0) this.logsExporter.exportLogs(logs);

      const spans = this.traces.flush();
      if (spans.length > 0) this.tracesExporter.exportSpans(spans);

      const seen = new Set<Exporter>();
      for (const exp of [this.metricsExporter, this.logsExporter, this.tracesExporter]) {
        if (!seen.has(exp)) {
          seen.add(exp);
          exp.flush();
        }
      }
      if (this.fileExporter && !seen.has(this.fileExporter)) {
        this.fileExporter.flush();
      }
    } catch {
      // Telemetry export failure must never crash Helm
    }
  }

  /** Shutdown — flush remaining data and clean up each exporter once. */
  shutdown(): void {
    this.flush();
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

/** Create an exporter based on type string, reusing the shared FileExporter when applicable. */
function createExporter(type: string, fileExporter?: FileExporter): Exporter {
  switch (type) {
    case "console":
      return new ConsoleExporter();
    case "file":
      return fileExporter ?? new NoopExporter();
    default:
      return new NoopExporter();
  }
}
