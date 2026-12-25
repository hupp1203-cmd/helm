// packages/telemetry/src/config.ts

import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { TelemetryConfig } from "./types.js";

/**
 * Load telemetry configuration from environment variables.
 *
 * Environment variables:
 *   HELM_TELEMETRY_ENABLED    — 1/0 (default: 0)
 *   HELM_METRICS_EXPORTER     — console, file, none (default: file when enabled, else none)
 *   HELM_LOGS_EXPORTER        — console, file, none (default: file when enabled, else none)
 *   HELM_TRACES_EXPORTER      — console, file, none (default: none)
 *   HELM_TELEMETRY_DIR        — file export directory (default: ~/.helm/telemetry/)
 *   HELM_LOG_USER_PROMPTS     — 1/0 (default: 0)
 *   HELM_LOG_TOOL_CONTENT     — 1/0 (default: 0)
 *   HELM_TELEMETRY_VERBOSE    — 1/0 (default: 0)
 */
export function loadTelemetryConfig(env: Record<string, string | undefined> = process.env): TelemetryConfig {
  const enabled = parseBool(env.HELM_TELEMETRY_ENABLED);
  const verbose = parseBool(env.HELM_TELEMETRY_VERBOSE);

  const metricsExporter = parseExporter(env.HELM_METRICS_EXPORTER) ?? (enabled ? "file" : "none");
  const logsExporter = parseExporter(env.HELM_LOGS_EXPORTER) ?? (enabled ? "file" : "none");
  const tracesExporter = parseExporter(env.HELM_TRACES_EXPORTER) ?? "none";

  const home = resolveHomeDir(env);
  const customDir = env.HELM_TELEMETRY_DIR?.trim();
  const fileExportDir = customDir ? customDir : join(home, ".helm", "telemetry");

  return {
    enabled,
    metricsExporter,
    logsExporter,
    tracesExporter,
    fileExportDir,
    logUserPrompts: parseBool(env.HELM_LOG_USER_PROMPTS),
    logToolContent: parseBool(env.HELM_LOG_TOOL_CONTENT),
    verbose,
  };
}

function resolveHomeDir(env: Record<string, string | undefined>): string {
  const envHome = env.HOME?.trim();
  if (envHome) return envHome;
  try {
    return homedir();
  } catch {
    return tmpdir();
  }
}

function parseBool(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

function parseExporter(value: string | undefined): "console" | "file" | "none" | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "console" || normalized === "file" || normalized === "none") {
    return normalized;
  }
  return undefined;
}
