// packages/prompt/src/variable-registry.ts

import { VariableSource, type VariableEntry } from "./types.js";

const DANGEROUS_VARIABLE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isValidVariableName(name: string): boolean {
  return name.length > 0 && !DANGEROUS_VARIABLE_KEYS.has(name);
}

/**
 * Variable registry with priority-based resolution.
 *
 * Priority (high → low):
 *   CLI_FLAG > PROJECT_FILE > GLOBAL_FILE > BUILTIN
 *
 * Higher-priority values override lower-priority ones.
 */
export class VariableRegistry {
  private variables = new Map<string, VariableEntry>();

  /**
   * Set a variable value with its source.
   * Only overrides if the new source has equal or higher priority.
   * Ignores empty and prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
   */
  set(name: string, value: string, source: VariableSource): void {
    if (!isValidVariableName(name)) {
      return;
    }
    const existing = this.variables.get(name);
    if (!existing || source >= existing.source) {
      this.variables.set(name, { value, source });
    }
  }

  /** Get a variable value (returns undefined if not set). */
  get(name: string): string | undefined {
    return this.variables.get(name)?.value;
  }

  /** Check if a variable is set. */
  has(name: string): boolean {
    return this.variables.has(name);
  }

  /** Remove a variable by name. Returns true if the variable existed. */
  delete(name: string): boolean {
    return this.variables.delete(name);
  }

  /** Get all variables as a plain null-prototype record (for template rendering). */
  toRecord(): Record<string, string> {
    const result = Object.create(null) as Record<string, string>;
    for (const [key, entry] of this.variables) {
      result[key] = entry.value;
    }
    return result;
  }

  /** Get the source of a variable. */
  getSource(name: string): VariableSource | undefined {
    return this.variables.get(name)?.source;
  }

  /** Merge another registry's variables. Lower-priority entries are skipped. */
  merge(other: VariableRegistry): void {
    for (const [key, entry] of other.variables) {
      this.set(key, entry.value, entry.source);
    }
  }

  /** Create an independent shallow-cloned copy of this registry. */
  clone(): VariableRegistry {
    const copy = new VariableRegistry();
    for (const [key, entry] of this.variables) {
      copy.variables.set(key, { value: entry.value, source: entry.source });
    }
    return copy;
  }

  /** Get all variable names. */
  names(): string[] {
    return [...this.variables.keys()];
  }

  /** Clear all variables. */
  clear(): void {
    this.variables.clear();
  }
}

/**
 * Register built-in variables (agent_name, timestamp, tool_count, etc.).
 */
export function registerBuiltinVariables(
  registry: VariableRegistry,
  options: {
    agentName?: string;
    providerName?: string;
    modelName?: string;
    toolCount?: number;
  },
): void {
  const safeToolCount =
    options.toolCount !== undefined && Number.isFinite(options.toolCount)
      ? options.toolCount
      : 0;

  const defaults: Record<string, string> = {
    agent_name: options.agentName ?? "Helm",
    provider_name: options.providerName ?? "unknown",
    model_name: options.modelName ?? "unknown",
    tool_count: String(safeToolCount),
    platform: process.platform,
    shell: process.env.SHELL || "/bin/sh",
  };

  for (const [name, value] of Object.entries(defaults)) {
    registry.set(name, value, VariableSource.BUILTIN);
  }

  // Dynamic built-in — always fresh
  registry.set("timestamp", new Date().toISOString(), VariableSource.BUILTIN);
}

/**
 * Parse a CLI variable string like "key=value" into [key, value].
 * Returns null if format is invalid or key is empty/forbidden.
 */
export function parseCliVariable(arg: string): [string, string] | null {
  const eqIdx = arg.indexOf("=");
  if (eqIdx <= 0) return null;
  const key = arg.slice(0, eqIdx).trim();
  if (!isValidVariableName(key)) return null;
  const value = arg.slice(eqIdx + 1);
  return [key, value];
}

/**
 * Load variables from a JSON file.
 * Expected format: { "key": "value", ... }
 */
export function loadVariablesFromFile(
  filePath: string,
  source: VariableSource,
  registry: VariableRegistry,
  readFileSync: (path: string, encoding: string) => string,
): void {
  try {
    const content = readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && isValidVariableName(key)) {
        registry.set(key, value, source);
      }
    }
  } catch {
    // File missing or invalid — silent skip
  }
}
