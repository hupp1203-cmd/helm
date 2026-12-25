import {
  type RunEvent,
  type Message,
  type Tool,
  type Provider,
  type PermissionPolicy,
  type TokenUsageSummary,
  JsonlJournal,
} from "@helm/core";
import {
  AgentLoop,
  ToolRuntime,
  PermissionRuntime,
  ScriptedProvider,
  type ScriptedResponse,
} from "@helm/runtime";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// ── Types ─────────────────────────────────────────────────────────────────

export type EvalAssertion =
  | { type: "event:exists"; eventType: string }
  | { type: "event:order"; eventTypes: string[] }
  | { type: "tool:called"; toolName: string; args?: Record<string, unknown> }
  | { type: "tool:count"; toolName?: string; min?: number; max?: number; equals?: number }
  | { type: "tool:sequence"; tools: string[]; exact?: boolean }
  | { type: "tool:denied"; toolName?: string; count?: number; min?: number; max?: number }
  | { type: "turns:max"; maxTurns: number }
  | { type: "cost:max"; maxUsd: number }
  | { type: "tokens:max"; maxTotal?: number; maxInput?: number; maxOutput?: number }
  | { type: "no:truncation" }
  | { type: "final:answer"; contains?: string; matches?: string; regex?: string | RegExp }
  | { type: "json:valid" }
  | { type: "json:has-keys"; keys?: string[]; expected?: string[] }
  | { type: "error:category"; errorCategory: string }
  | { type: "no:error" };

export interface EvalCase {
  name: string;
  description?: string;
  /** Scripted responses (used with ScriptedProvider when `provider` is omitted). */
  script?: ScriptedResponse[];
  /** Optional custom or live Provider; falls back to `ScriptedProvider(script)` when omitted. */
  provider?: Provider;
  tools?: Tool[];
  assertions: EvalAssertion[];
  userMessage?: string;
  maxTurns?: number;
  maxDurationMs?: number;
  signal?: AbortSignal;
  permissionPolicy?: PermissionPolicy;
  permissionRuntime?: PermissionRuntime;
  resolveUsageMeta?: (
    usage: TokenUsageSummary,
  ) => { provider?: string; model?: string; costUsd?: number } | undefined;
}

export interface EvalSuiteOptions {
  concurrency?: number;
  signal?: AbortSignal;
  stopOnFirstFailure?: boolean;
  /** Default live/custom provider used for suite cases without an explicit per-case `provider`. */
  defaultProvider?: Provider;
  /** Per-case provider factory (preferred over `defaultProvider` for concurrent live suites). */
  providerFactory?: (evalCase: EvalCase) => Provider;
}

export interface EvalResult {
  assertion: EvalAssertion;
  pass: boolean;
  actual: unknown;
  expected: unknown;
  message?: string;
}

export interface EvalCaseResult {
  caseName: string;
  pass: boolean;
  results: EvalResult[];
  /** Number of turns executed (`turn:start` count). */
  turns?: number;
  /** Case execution duration in milliseconds. */
  durationMs?: number;
  /** Total recorded USD cost across `usage:record` events (if any). */
  costUsd?: number;
}

export interface EvalSuiteResult {
  cases: EvalCaseResult[];
  totalCases: number;
  passedCases: number;
  failedCases: number;
  totalAssertions: number;
  passedAssertions: number;
  failedAssertions: number;
  summary: string;
}

// ── Provider wrapper ──────────────────────────────────────────────────────

class CapturingProvider implements Provider {
  public messages: Message[] = [];

  constructor(private inner: Provider) {}

  setTools(tools: Parameters<NonNullable<Provider["setTools"]>>[0]): void {
    this.inner.setTools?.(tools);
  }

  async send(
    messages: Message[],
    signal?: AbortSignal,
  ): Promise<Message> {
    const response = await this.inner.send(messages, signal);
    this.messages.push(response);
    return response;
  }
}

// ── Journal reader ────────────────────────────────────────────────────────

function readJournal(filePath: string): { events: RunEvent[]; parseErrors: string[] } {
  const events: RunEvent[] = [];
  const parseErrors: string[] = [];
  try {
    const content = fs.readFileSync(filePath, "utf-8");
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (
          parsed === null ||
          typeof parsed !== "object" ||
          Array.isArray(parsed) ||
          typeof (parsed as Record<string, unknown>).type !== "string" ||
          ((parsed as Record<string, unknown>).type as string).length === 0
        ) {
          parseErrors.push(`Invalid event object at line ${i + 1}`);
          continue;
        }
        events.push(parsed as RunEvent);
      } catch {
        parseErrors.push(`Malformed JSON at line ${i + 1}`);
      }
    }
  } catch (err) {
    parseErrors.push(err instanceof Error ? err.message : String(err));
  }
  return { events, parseErrors };
}

// ── Helpers ───────────────────────────────────────────────────────────────

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.hasOwn(objB, k) && deepEqual(objA[k], objB[k]));
}

function isSubset(
  expected: Record<string, unknown>,
  actual: unknown,
): boolean {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
  const actObj = actual as Record<string, unknown>;
  return Object.entries(expected).every(
    ([key, value]) => Object.hasOwn(actObj, key) && deepEqual(actObj[key], value),
  );
}

function isSubsequence(actual: string[], expected: string[]): boolean {
  let ei = 0;
  for (const a of actual) {
    if (ei < expected.length && a === expected[ei]) {
      ei++;
    }
  }
  return ei === expected.length;
}

function sumTokens(events: RunEvent[], capturedMessages: Message[]): {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
} {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let reasoningTokens = 0;
  let sawUsageEvent = false;

  for (const e of events) {
    if (e.type !== "usage:record") continue;
    sawUsageEvent = true;
    if (Number.isFinite(e.inputTokens)) inputTokens += e.inputTokens;
    if (Number.isFinite(e.outputTokens)) outputTokens += e.outputTokens;
    if (e.cachedTokens !== undefined && Number.isFinite(e.cachedTokens)) {
      cachedTokens += e.cachedTokens;
    }
    if (e.reasoningTokens !== undefined && Number.isFinite(e.reasoningTokens)) {
      reasoningTokens += e.reasoningTokens;
    }
  }

  // Fallback to captured assistant messages when no usage:record events exist
  if (!sawUsageEvent) {
    for (const m of capturedMessages) {
      if (m.role !== "assistant" || !m.usage) continue;
      if (Number.isFinite(m.usage.inputTokens)) inputTokens += m.usage.inputTokens;
      if (Number.isFinite(m.usage.outputTokens)) outputTokens += m.usage.outputTokens;
      if (m.usage.cachedTokens !== undefined && Number.isFinite(m.usage.cachedTokens)) {
        cachedTokens += m.usage.cachedTokens;
      }
      if (m.usage.reasoningTokens !== undefined && Number.isFinite(m.usage.reasoningTokens)) {
        reasoningTokens += m.usage.reasoningTokens;
      }
    }
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cachedTokens,
    reasoningTokens,
  };
}

function resolveConcurrency(requested: number | undefined, caseCount: number): number {
  if (caseCount <= 0) return 0;
  if (requested === undefined) return 1;
  if (requested === Infinity) return caseCount;
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested < 1) {
    return 1;
  }
  return Math.min(caseCount, Math.floor(requested));
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (!a) return b;
  if (!b) return a;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([a, b]);
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (a.aborted || b.aborted) {
    controller.abort();
  } else {
    a.addEventListener("abort", abort, { once: true });
    b.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
}

function extractFinalAnswerContent(
  events: RunEvent[],
  capturedMessages: Message[],
): string | null {
  const lastAssistant = [...capturedMessages]
    .reverse()
    .find((m) => m.role === "assistant");
  if (lastAssistant) return lastAssistant.content;
  const lastAssistantEvent = [...events]
    .reverse()
    .find(
      (e): e is Extract<RunEvent, { type: "assistant:text" }> =>
        e.type === "assistant:text",
    );
  return lastAssistantEvent ? lastAssistantEvent.content : null;
}

function parseJsonAnswer(
  content: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = content.trim();
  if (!trimmed) {
    return { ok: false, error: "empty assistant answer" };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch (directErr) {
    const fenceRe = /```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```/gi;
    let match: RegExpExecArray | null;
    while ((match = fenceRe.exec(trimmed)) !== null) {
      const inner = match[1]!.trim();
      if (!inner) continue;
      try {
        return { ok: true, value: JSON.parse(inner) };
      } catch {
        // Try next fenced block if present
      }
    }
    return {
      ok: false,
      error: directErr instanceof Error ? directErr.message : String(directErr),
    };
  }
}

// ── Assertion evaluation ──────────────────────────────────────────────────

export function evaluateAssertion(
  assertion: EvalAssertion,
  events: RunEvent[],
  capturedMessages: Message[],
): EvalResult {
  const eventTypes = events.map((e) => e.type);

  switch (assertion.type) {
    case "event:exists": {
      const found = events.some((e) => e.type === assertion.eventType);
      return {
        assertion,
        pass: found,
        actual: eventTypes,
        expected: assertion.eventType,
        message: found
          ? undefined
          : `expected event "${assertion.eventType}" not found`,
      };
    }

    case "event:order": {
      const pass = isSubsequence(eventTypes, assertion.eventTypes);
      return {
        assertion,
        pass,
        actual: eventTypes,
        expected: assertion.eventTypes,
        message: pass ? undefined : `expected subsequence not found`,
      };
    }

    case "tool:called": {
      const matchingCalls = events.filter(
        (e) => e.type === "tool:call" && e.toolName === assertion.toolName,
      );
      let pass = matchingCalls.length > 0;
      if (pass && assertion.args !== undefined) {
        pass = matchingCalls.some((tc) => {
          if (tc.type !== "tool:call") return false;
          return isSubset(assertion.args!, tc.args);
        });
      }
      const toolCalls = events
        .filter((e) => e.type === "tool:call")
        .map((e) =>
          e.type === "tool:call"
            ? { toolName: e.toolName, args: e.args }
            : null,
        );
      return {
        assertion,
        pass,
        actual: toolCalls,
        expected: {
          toolName: assertion.toolName,
          ...(assertion.args !== undefined ? { args: assertion.args } : {}),
        },
        message: pass
          ? undefined
          : `expected tool "${assertion.toolName}" to be called${assertion.args !== undefined ? " with matching args" : ""}`,
      };
    }

    case "tool:count": {
      const count = events.filter(
        (e) =>
          e.type === "tool:call" &&
          (assertion.toolName === undefined || e.toolName === assertion.toolName),
      ).length;
      const failsEquals = assertion.equals !== undefined && count !== assertion.equals;
      const failsMin = assertion.min !== undefined && count < assertion.min;
      const failsMax = assertion.max !== undefined && count > assertion.max;
      const pass = !failsEquals && !failsMin && !failsMax;
      const label = assertion.toolName ? `tool "${assertion.toolName}"` : "tools";
      let message: string | undefined;
      if (failsEquals) {
        message = `expected ${label} count === ${assertion.equals}, got ${count}`;
      } else if (failsMin) {
        message = `expected ${label} count >= ${assertion.min}, got ${count}`;
      } else if (failsMax) {
        message = `expected ${label} count <= ${assertion.max}, got ${count}`;
      }
      return {
        assertion,
        pass,
        actual: count,
        expected: {
          ...(assertion.toolName !== undefined ? { toolName: assertion.toolName } : {}),
          ...(assertion.equals !== undefined ? { equals: assertion.equals } : {}),
          ...(assertion.min !== undefined ? { min: assertion.min } : {}),
          ...(assertion.max !== undefined ? { max: assertion.max } : {}),
        },
        message,
      };
    }

    case "tool:sequence": {
      const calledTools = events
        .filter((e): e is Extract<RunEvent, { type: "tool:call" }> => e.type === "tool:call")
        .map((e) => e.toolName);
      const pass = assertion.exact
        ? calledTools.length === assertion.tools.length &&
          calledTools.every((t, i) => t === assertion.tools[i])
        : isSubsequence(calledTools, assertion.tools);
      return {
        assertion,
        pass,
        actual: calledTools,
        expected: {
          tools: assertion.tools,
          ...(assertion.exact ? { exact: true } : {}),
        },
        message: pass
          ? undefined
          : `expected tool ${assertion.exact ? "exact sequence" : "sequence"} [${assertion.tools.join(", ")}], got [${calledTools.join(", ")}]`,
      };
    }

    case "tool:denied": {
      const denials = events.filter(
        (e) =>
          (e.type === "permission:denied" || e.type === "hook:deny") &&
          (assertion.toolName === undefined || e.toolName === assertion.toolName),
      );
      const count = denials.length;
      const hasExplicitBound =
        assertion.count !== undefined ||
        assertion.min !== undefined ||
        assertion.max !== undefined;
      const effectiveMin = hasExplicitBound ? assertion.min : 1;

      const failsCount = assertion.count !== undefined && count !== assertion.count;
      const failsMin = effectiveMin !== undefined && count < effectiveMin;
      const failsMax = assertion.max !== undefined && count > assertion.max;
      const pass = !failsCount && !failsMin && !failsMax;
      const label = assertion.toolName ? `tool "${assertion.toolName}"` : "any tool";
      let message: string | undefined;
      if (failsCount) {
        message = `expected ${label} denial count === ${assertion.count}, got ${count}`;
      } else if (failsMin) {
        message = `expected ${label} denial count >= ${effectiveMin}, got ${count}`;
      } else if (failsMax) {
        message = `expected ${label} denial count <= ${assertion.max}, got ${count}`;
      }

      return {
        assertion,
        pass,
        actual: count,
        expected: {
          ...(assertion.toolName !== undefined ? { toolName: assertion.toolName } : {}),
          ...(assertion.count !== undefined ? { count: assertion.count } : {}),
          ...(effectiveMin !== undefined ? { min: effectiveMin } : {}),
          ...(assertion.max !== undefined ? { max: assertion.max } : {}),
        },
        message,
      };
    }

    case "turns:max": {
      const turns = events.filter((e) => e.type === "turn:start").length;
      const pass = Number.isFinite(assertion.maxTurns) && turns <= assertion.maxTurns;
      return {
        assertion,
        pass,
        actual: turns,
        expected: assertion.maxTurns,
        message: pass ? undefined : `expected at most ${assertion.maxTurns} turn(s), got ${turns}`,
      };
    }

    case "cost:max": {
      let totalCost = 0;
      for (const e of events) {
        if (e.type === "usage:record" && e.costUsd !== undefined && Number.isFinite(e.costUsd)) {
          totalCost += e.costUsd;
        }
      }
      const validBound = Number.isFinite(assertion.maxUsd) && assertion.maxUsd >= 0;
      const pass = validBound && totalCost <= assertion.maxUsd;
      return {
        assertion,
        pass,
        actual: totalCost,
        expected: assertion.maxUsd,
        message: pass
          ? undefined
          : validBound
            ? `expected total cost <= $${assertion.maxUsd.toFixed(6)}, got $${totalCost.toFixed(6)}`
            : `invalid maxUsd bound: ${String(assertion.maxUsd)}`,
      };
    }

    case "tokens:max": {
      const hasBound =
        assertion.maxTotal !== undefined ||
        assertion.maxInput !== undefined ||
        assertion.maxOutput !== undefined;
      const totals = sumTokens(events, capturedMessages);
      if (!hasBound) {
        return {
          assertion,
          pass: false,
          actual: totals,
          expected: assertion,
          message: "tokens:max requires at least one of maxTotal, maxInput, or maxOutput",
        };
      }
      const failures: string[] = [];
      if (assertion.maxInput !== undefined) {
        if (!Number.isFinite(assertion.maxInput) || totals.inputTokens > assertion.maxInput) {
          failures.push(`inputTokens ${totals.inputTokens} > ${assertion.maxInput}`);
        }
      }
      if (assertion.maxOutput !== undefined) {
        if (!Number.isFinite(assertion.maxOutput) || totals.outputTokens > assertion.maxOutput) {
          failures.push(`outputTokens ${totals.outputTokens} > ${assertion.maxOutput}`);
        }
      }
      if (assertion.maxTotal !== undefined) {
        if (!Number.isFinite(assertion.maxTotal) || totals.totalTokens > assertion.maxTotal) {
          failures.push(`totalTokens ${totals.totalTokens} > ${assertion.maxTotal}`);
        }
      }
      const pass = failures.length === 0;
      return {
        assertion,
        pass,
        actual: totals,
        expected: {
          ...(assertion.maxTotal !== undefined ? { maxTotal: assertion.maxTotal } : {}),
          ...(assertion.maxInput !== undefined ? { maxInput: assertion.maxInput } : {}),
          ...(assertion.maxOutput !== undefined ? { maxOutput: assertion.maxOutput } : {}),
        },
        message: pass ? undefined : `token limit exceeded: ${failures.join(", ")}`,
      };
    }

    case "no:truncation": {
      const reasons: string[] = [];
      for (const e of events) {
        if (e.type === "turn:end" && (e.truncated === true || e.finishReason === "length")) {
          reasons.push(`turn ${e.turnIndex} truncated (finishReason=${e.finishReason ?? "unknown"})`);
        } else if (e.type === "run:end" && e.truncated === true) {
          reasons.push(`run ${e.runId} ended truncated`);
        } else if (e.type === "error" && e.errorCategory === "max_tokens_exceeded") {
          reasons.push(`error max_tokens_exceeded: ${e.message}`);
        }
      }
      for (let i = 0; i < capturedMessages.length; i++) {
        const msg = capturedMessages[i]!;
        if (msg.role === "assistant" && msg.finishReason === "length") {
          reasons.push(`assistant message #${i} finishReason=length`);
        }
      }
      const pass = reasons.length === 0;
      return {
        assertion,
        pass,
        actual: reasons,
        expected: "no truncation",
        message: pass ? undefined : `unexpected truncation detected: ${reasons.join("; ")}`,
      };
    }

    case "final:answer": {
      const lastAssistant = [...capturedMessages]
        .reverse()
        .find((m) => m.role === "assistant");
      let content: string | null = lastAssistant ? lastAssistant.content : null;
      if (content === null) {
        const lastAssistantEvent = [...events]
          .reverse()
          .find((e): e is Extract<RunEvent, { type: "assistant:text" }> => e.type === "assistant:text");
        if (lastAssistantEvent) {
          content = lastAssistantEvent.content;
        }
      }

      let compiledRegex: RegExp | null = null;
      let regexError: string | undefined;
      if (assertion.regex !== undefined) {
        if (assertion.regex instanceof RegExp) {
          compiledRegex = assertion.regex;
        } else {
          try {
            compiledRegex = new RegExp(assertion.regex);
          } catch (err) {
            regexError = err instanceof Error ? err.message : String(err);
          }
        }
      }

      const failsContains =
        content !== null && assertion.contains !== undefined && !content.includes(assertion.contains);
      const failsMatches =
        content !== null && assertion.matches !== undefined && content !== assertion.matches;
      const failsRegex =
        regexError !== undefined ||
        (content !== null && compiledRegex !== null && !compiledRegex.test(content));
      const pass = content !== null && !failsContains && !failsMatches && !failsRegex;

      let message: string | undefined;
      if (!pass) {
        if (regexError) {
          message = `invalid regex pattern "${String(assertion.regex)}": ${regexError}`;
        } else if (content === null) {
          message = "no assistant message captured";
        } else if (failsContains) {
          message = `expected final answer to contain "${assertion.contains}", got "${content}"`;
        } else if (failsMatches) {
          message = `expected final answer to match "${assertion.matches}", got "${content}"`;
        } else {
          message = `expected final answer to match regex /${compiledRegex?.source}/, got "${content}"`;
        }
      }

      return {
        assertion,
        pass,
        actual: content,
        expected: {
          ...(assertion.contains !== undefined ? { contains: assertion.contains } : {}),
          ...(assertion.matches !== undefined ? { matches: assertion.matches } : {}),
          ...(assertion.regex !== undefined
            ? { regex: assertion.regex instanceof RegExp ? assertion.regex.source : assertion.regex }
            : {}),
        },
        message,
      };
    }

    case "error:category": {
      const matchingErrors = events.filter(
        (e) =>
          e.type === "error" &&
          (e.errorCategory === assertion.errorCategory ||
            e.errorType === assertion.errorCategory),
      );
      const pass = matchingErrors.length > 0;
      const errors = events
        .filter((e) => e.type === "error")
        .map((e) =>
          e.type === "error"
            ? {
                errorType: e.errorType,
                errorCategory: e.errorCategory,
                message: e.message,
              }
            : null,
        );
      return {
        assertion,
        pass,
        actual: errors,
        expected: assertion.errorCategory,
        message: pass
          ? undefined
          : `expected error with category "${assertion.errorCategory}" not found`,
      };
    }

    case "json:valid": {
      const content = extractFinalAnswerContent(events, capturedMessages);
      if (content === null) {
        return {
          assertion,
          pass: false,
          actual: null,
          expected: "valid JSON",
          message: "no assistant message captured",
        };
      }
      const parsed = parseJsonAnswer(content);
      return {
        assertion,
        pass: parsed.ok,
        actual: parsed.ok ? parsed.value : content,
        expected: "valid JSON",
        message: parsed.ok ? undefined : `final answer is not valid JSON: ${parsed.error}`,
      };
    }

    case "json:has-keys": {
      const requiredKeys = assertion.keys ?? assertion.expected;
      if (!Array.isArray(requiredKeys)) {
        return {
          assertion,
          pass: false,
          actual: null,
          expected: assertion,
          message: "json:has-keys requires a keys/expected string[]",
        };
      }
      const content = extractFinalAnswerContent(events, capturedMessages);
      if (content === null) {
        return {
          assertion,
          pass: false,
          actual: null,
          expected: requiredKeys,
          message: "no assistant message captured",
        };
      }
      const parsed = parseJsonAnswer(content);
      if (!parsed.ok) {
        return {
          assertion,
          pass: false,
          actual: content,
          expected: requiredKeys,
          message: `final answer is not valid JSON: ${parsed.error}`,
        };
      }
      if (parsed.value === null || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        const kind = parsed.value === null ? "null" : Array.isArray(parsed.value) ? "array" : typeof parsed.value;
        return {
          assertion,
          pass: false,
          actual: parsed.value,
          expected: requiredKeys,
          message: `expected JSON object with keys [${requiredKeys.join(", ")}], got ${kind}`,
        };
      }
      const obj = parsed.value as Record<string, unknown>;
      const missing = requiredKeys.filter((k) => !Object.hasOwn(obj, k));
      const pass = missing.length === 0;
      return {
        assertion,
        pass,
        actual: Object.keys(obj),
        expected: requiredKeys,
        message: pass ? undefined : `missing required JSON key(s): ${missing.join(", ")}`,
      };
    }

    case "no:error": {
      const errorEvents = events.filter((e) => e.type === "error");
      const pass = errorEvents.length === 0;
      return {
        assertion,
        pass,
        actual: errorEvents,
        expected: "no errors",
        message: pass
          ? undefined
          : `expected no errors but found ${errorEvents.length}`,
      };
    }

    default: {
      const _exhaustive: never = assertion;
      return {
        assertion: _exhaustive,
        pass: false,
        actual: null,
        expected: null,
        message: `unknown assertion type`,
      };
    }
  }
}

// ── Runner ────────────────────────────────────────────────────────────────

function extractCaseMetrics(
  events: RunEvent[],
  wallDurationMs: number,
): { turns: number; durationMs: number; costUsd?: number } {
  let turns = 0;
  let rootRunId: string | null = null;
  let startTs: number | null = null;
  let endTs: number | null = null;
  let totalCost = 0;
  let sawCost = false;

  for (const e of events) {
    if (e.type === "turn:start") {
      turns++;
    } else if (e.type === "run:start" && !e.parentRunId && rootRunId === null) {
      rootRunId = e.runId;
      startTs = e.timestamp;
    } else if (e.type === "run:end" && (rootRunId === null || e.runId === rootRunId)) {
      endTs = e.timestamp;
    } else if (e.type === "usage:record" && e.costUsd !== undefined && Number.isFinite(e.costUsd)) {
      totalCost += e.costUsd;
      sawCost = true;
    }
  }

  const durationMs =
    startTs !== null && endTs !== null && endTs >= startTs
      ? endTs - startTs
      : Math.max(0, wallDurationMs);

  return {
    turns,
    durationMs,
    ...(sawCost
      ? { costUsd: Math.round(totalCost * 1_000_000_000_000) / 1_000_000_000_000 }
      : {}),
  };
}

export class EvalRunner {
  private runSeq = 0;

  async runCase(
    evalCase: EvalCase,
    suiteSignal?: AbortSignal,
    suiteProvider?: Provider,
  ): Promise<EvalCaseResult> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-eval-"));
    const journalPath = path.join(tmpDir, "journal.jsonl");
    const wallStart = Date.now();

    try {
      const toolRuntime =
        evalCase.permissionRuntime || evalCase.permissionPolicy
          ? new ToolRuntime(
              evalCase.permissionRuntime ?? new PermissionRuntime(),
              evalCase.permissionPolicy,
            )
          : new ToolRuntime();
      if (evalCase.tools) {
        for (const tool of evalCase.tools) {
          toolRuntime.register(tool);
        }
      }

      let baseProvider: Provider;
      if (evalCase.provider) {
        baseProvider = evalCase.provider;
      } else if (suiteProvider) {
        baseProvider = suiteProvider;
      } else if (evalCase.script) {
        baseProvider = new ScriptedProvider(evalCase.script);
      } else {
        throw new Error(
          `EvalCase "${evalCase.name}" must specify either "provider" or "script"`,
        );
      }
      const capturingProvider = new CapturingProvider(baseProvider);

      const journal = new JsonlJournal(journalPath);

      const seq = ++this.runSeq;
      const runId = `eval-${evalCase.name.replace(/[^a-zA-Z0-9_-]/g, "_")}-${seq}`;
      const userMessage = evalCase.userMessage ?? "Run this eval case";
      const signal = combineSignals(suiteSignal, evalCase.signal);

      const agentLoop = new AgentLoop(
        capturingProvider,
        toolRuntime,
        journal,
        {
          maxTurns: evalCase.maxTurns ?? 10,
          ...(evalCase.maxDurationMs !== undefined ? { maxDurationMs: evalCase.maxDurationMs } : {}),
          ...(signal ? { signal } : {}),
          ...(evalCase.resolveUsageMeta ? { resolveUsageMeta: evalCase.resolveUsageMeta } : {}),
        },
      );

      try {
        await journal.open();
        await agentLoop.run(runId, userMessage);
      } finally {
        try {
          await journal.close();
        } catch {
          // Best-effort close
        }
      }

      const wallDurationMs = Math.max(0, Date.now() - wallStart);
      const { events, parseErrors } = readJournal(journalPath);

      const results = evalCase.assertions.map((assertion) =>
        evaluateAssertion(assertion, events, capturingProvider.messages),
      );
      if (parseErrors.length > 0) {
        results.push({
          assertion: { type: "no:error" },
          pass: false,
          actual: parseErrors,
          expected: "valid JSONL journal",
          message: `journal read error: ${parseErrors.join("; ")}`,
        });
      }

      const pass = results.every((r) => r.pass);
      const metrics = extractCaseMetrics(events, wallDurationMs);

      return {
        caseName: evalCase.name,
        pass,
        results,
        turns: metrics.turns,
        durationMs: metrics.durationMs,
        ...(metrics.costUsd !== undefined ? { costUsd: metrics.costUsd } : {}),
      };
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }

  async runSuite(
    cases: EvalCase[],
    options: EvalSuiteOptions = {},
  ): Promise<EvalSuiteResult> {
    if (cases.length === 0) {
      return {
        cases: [],
        totalCases: 0,
        passedCases: 0,
        failedCases: 0,
        totalAssertions: 0,
        passedAssertions: 0,
        failedAssertions: 0,
        summary: "Cases: 0/0 passed\nAssertions: 0/0 passed",
      };
    }

    const concurrency = resolveConcurrency(options.concurrency, cases.length);
    const caseResults: Array<EvalCaseResult | undefined> = new Array(cases.length);
    let stopped = false;

    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        if (stopped || options.signal?.aborted) return;
        const idx = nextIndex++;
        if (idx >= cases.length) return;
        const evalCase = cases[idx]!;
        const caseStart = Date.now();
        let result: EvalCaseResult;
        try {
          const suiteProvider = evalCase.provider
            ? undefined
            : options.providerFactory
              ? options.providerFactory(evalCase)
              : options.defaultProvider;
          result = await this.runCase(evalCase, options.signal, suiteProvider);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          result = {
            caseName: evalCase.name,
            pass: false,
            turns: 0,
            durationMs: Math.max(0, Date.now() - caseStart),
            results: [
              {
                assertion: { type: "no:error" },
                pass: false,
                actual: message,
                expected: "case runs without throwing",
                message: `case setup/execution failed: ${message}`,
              },
            ],
          };
        }
        caseResults[idx] = result;
        if (!result.pass && options.stopOnFirstFailure) {
          stopped = true;
        }
      }
    };

    const workers = Array.from({ length: concurrency }, () => worker());
    await Promise.all(workers);

    const completedCases = caseResults.filter(
      (c): c is EvalCaseResult => c !== undefined,
    );
    const passedCases = completedCases.filter((c) => c.pass).length;
    const failedCases = completedCases.filter((c) => !c.pass).length;
    const totalAssertions = completedCases.reduce(
      (sum, c) => sum + c.results.length,
      0,
    );
    const passedAssertions = completedCases.reduce(
      (sum, c) => sum + c.results.filter((r) => r.pass).length,
      0,
    );
    const failedAssertions = totalAssertions - passedAssertions;

    const lines: string[] = [];
    lines.push(`Cases: ${passedCases}/${completedCases.length} passed`);
    for (const cr of completedCases) {
      const status = cr.pass ? "PASS" : "FAIL";
      lines.push(`  ${status}  ${cr.caseName}`);
      for (const r of cr.results) {
        if (!r.pass) {
          lines.push(`    X ${r.message ?? "assertion failed"}`);
        }
      }
    }
    lines.push(`Assertions: ${passedAssertions}/${totalAssertions} passed`);

    return {
      cases: completedCases,
      totalCases: completedCases.length,
      passedCases,
      failedCases,
      totalAssertions,
      passedAssertions,
      failedAssertions,
      summary: lines.join("\n"),
    };
  }
}

// ── Markdown formatting ───────────────────────────────────────────────────

function escapeMarkdownCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

function formatEvalDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatEvalCost(costUsd: number | undefined): string {
  if (costUsd === undefined || !Number.isFinite(costUsd)) return "-";
  return `$${costUsd.toFixed(6)}`;
}

/**
 * Format an EvalSuiteResult as a clean Markdown pass/fail table showing
 * per-case assertions, turns, duration, and cost (plus failed assertion details).
 */
export function formatEvalMarkdown(result: EvalSuiteResult): string {
  const overall = result.failedCases === 0 ? "PASS" : "FAIL";
  const summaryParts = [
    `**Status:** ${overall}`,
    `**Cases:** ${result.passedCases}/${result.totalCases} passed`,
    `**Assertions:** ${result.passedAssertions}/${result.totalAssertions} passed`,
  ];

  const durations = result.cases
    .map((c) => c.durationMs)
    .filter((d): d is number => d !== undefined && Number.isFinite(d));
  if (durations.length > 0) {
    const totalDuration = durations.reduce((a, b) => a + b, 0);
    summaryParts.push(`**Duration:** ${formatEvalDuration(totalDuration)}`);
  }

  const costs = result.cases
    .map((c) => c.costUsd)
    .filter((c): c is number => c !== undefined && Number.isFinite(c));
  if (costs.length > 0) {
    const totalCost = costs.reduce((a, b) => a + b, 0);
    summaryParts.push(`**Cost:** ${formatEvalCost(totalCost)}`);
  }

  const lines: string[] = [
    "# Eval Suite Results",
    "",
    summaryParts.join(" · "),
    "",
  ];

  if (result.cases.length === 0) {
    lines.push("_No eval cases executed._");
    return lines.join("\n");
  }

  lines.push("| Case | Status | Assertions | Turns | Duration | Cost |");
  lines.push("| --- | :---: | :---: | ---: | ---: | ---: |");

  for (const cr of result.cases) {
    const passed = cr.results.filter((r) => r.pass).length;
    const total = cr.results.length;
    const status = cr.pass ? "PASS" : "FAIL";
    const turnsCell =
      cr.turns !== undefined && Number.isFinite(cr.turns) ? String(cr.turns) : "-";
    lines.push(
      `| ${escapeMarkdownCell(cr.caseName)} | ${status} | ${passed}/${total} | ${turnsCell} | ${formatEvalDuration(cr.durationMs)} | ${formatEvalCost(cr.costUsd)} |`,
    );
  }

  const failures: Array<{ caseName: string; type: string; message: string }> = [];
  for (const cr of result.cases) {
    for (const r of cr.results) {
      if (!r.pass) {
        failures.push({
          caseName: cr.caseName,
          type: r.assertion.type,
          message: r.message ?? "assertion failed",
        });
      }
    }
  }

  if (failures.length > 0) {
    lines.push("", "## Failed Assertions", "");
    for (const f of failures) {
      lines.push(`- **${escapeMarkdownCell(f.caseName)}** (\`${f.type}\`): ${f.message}`);
    }
  }

  return lines.join("\n");
}
