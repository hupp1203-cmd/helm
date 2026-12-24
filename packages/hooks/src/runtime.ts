// packages/hooks/src/runtime.ts

import type {
  HookEvent,
  HookConfig,
  HookInput,
  HookResult,
  HookAggregateResult,
  HookDecision,
} from "./types.js";
import { loadHookConfig } from "./config.js";
import { getMatchingRules } from "./matcher.js";
import { executeHandler } from "./executor.js";
import { TrustRegistry } from "./trust.js";

export interface HookRuntimeOptions {
  /** Project root for .helm/hooks.json. */
  projectRoot?: string;
  /** Home directory for ~/.helm/hooks.json and trust.json. */
  homeDir?: string;
  /** Session ID for hook input. */
  sessionId?: string;
  /** Current working directory for hook input. */
  cwd?: string;
  /** Whether to skip trust checks (--dangerously-bypass-hook-trust). */
  bypassTrust?: boolean;
  /** Disabled hook events (--disable-hook=pre:tool). */
  disabledEvents?: Set<HookEvent>;
  /** Whether all hooks are disabled (--no-hooks). */
  disabled?: boolean;
  /** External abort signal. */
  signal?: AbortSignal;
}

/**
 * Hook runtime — executes lifecycle hooks at key agent events.
 */
export class HookRuntime {
  private config: HookConfig;
  private trust: TrustRegistry;
  private sessionId: string;
  private cwd: string;
  private bypassTrust: boolean;
  private disabledEvents: Set<HookEvent>;
  private disabled: boolean;
  private signal?: AbortSignal;

  constructor(options: HookRuntimeOptions = {}) {
    this.config = loadHookConfig({
      projectRoot: options.projectRoot,
      homeDir: options.homeDir,
    });
    this.trust = new TrustRegistry(options.homeDir, options.projectRoot);
    this.sessionId = options.sessionId ?? `session_${Date.now()}`;
    this.cwd = options.cwd ?? process.cwd();
    this.bypassTrust = options.bypassTrust ?? false;
    this.disabledEvents = options.disabledEvents ?? new Set();
    this.disabled = options.disabled ?? false;
    this.signal = options.signal;
  }

  /**
   * Execute hooks for a given event.
   *
   * @returns aggregate result, or null if hooks are disabled / no hooks match
   */
  async execute(
    event: HookEvent,
    context: {
      toolName?: string;
      toolInput?: Record<string, unknown>;
      toolOutput?: string;
      prompt?: string;
      error?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<HookAggregateResult | null> {
    if (this.disabled) return null;
    if (this.disabledEvents.has(event)) return null;

    const rules = getMatchingRules(this.config, event, context.toolName);
    if (rules.length === 0) return null;

    const input: HookInput = {
      event,
      session_id: this.sessionId,
      tool_name: context.toolName,
      tool_input: context.toolInput,
      tool_output: context.toolOutput,
      cwd: this.cwd,
      timestamp: new Date().toISOString(),
      prompt: context.prompt,
      error: context.error,
    };

    const effectiveSignal =
      this.signal && context.signal
        ? AbortSignal.any([this.signal, context.signal])
        : (context.signal ?? this.signal);

    const results: HookResult[] = [];
    const systemMessages: string[] = [];
    let finalDecision: HookDecision = "allow";
    let denyReason: string | undefined;
    let modifiedInput: Record<string, unknown> | undefined;
    let hadUntrusted = false;

    outer: for (const rule of rules) {
      for (const handler of rule.handlers) {
        // Trust check
        if (!this.bypassTrust && !this.trust.isTrusted(handler.command, this.cwd)) {
          hadUntrusted = true;
          results.push({
            decision: "allow",
            error: `Hook not trusted: ${handler.command}`,
            durationMs: 0,
          });
          continue;
        }

        const result = await executeHandler(handler, input, effectiveSignal);
        results.push(result);

        if (result.systemMessage) {
          systemMessages.push(result.systemMessage);
        }

        // Deny takes precedence and short-circuits subsequent hooks
        if (result.decision === "deny") {
          finalDecision = "deny";
          denyReason = result.reason ?? "Hook denied";
          modifiedInput = undefined;
          break outer;
        }

        // Chain modified input so subsequent hooks inspect the updated payload
        if (result.decision === "modify" && result.modifiedInput) {
          finalDecision = "modify";
          modifiedInput = result.modifiedInput;
          input.tool_input = result.modifiedInput;
        }
      }
    }

    return {
      decision: finalDecision,
      reason: denyReason,
      modifiedInput,
      systemMessages,
      results,
      hadUntrusted,
    };
  }

  /**
   * Check if there are hooks registered for a given event.
   */
  hasHooksFor(event: HookEvent, toolName?: string): boolean {
    if (this.disabled) return false;
    if (this.disabledEvents.has(event)) return false;
    return getMatchingRules(this.config, event, toolName).length > 0;
  }

  /**
   * Get the raw hook config (for inspection/listing).
   */
  getConfig(): HookConfig {
    return this.config;
  }

  /**
   * Get the trust registry (for trust management commands).
   */
  getTrust(): TrustRegistry {
    return this.trust;
  }
}
