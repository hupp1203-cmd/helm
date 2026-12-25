import {
  type RunEvent,
  type Message,
  type Tool,
  type Provider,
  JsonlJournal,
} from "@helm/core";
import {
  AgentLoop,
  ToolRuntime,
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
  | { type: "turns:max"; maxTurns: number }
  | { type: "cost:max"; maxUsd: number }
  | { type: "final:answer"; contains?: string; matches?: string }
  | { type: "error:category"; errorCategory: string }
  | { type: "no:error" };

export interface EvalCase {
  name: string;
  description?: string;
  script: ScriptedResponse[];
  tools?: Tool[];
  assertions: EvalAssertion[];
  userMessage?: string;
  maxTurns?: number;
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
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed) continue;
      try {
        events.push(JSON.parse(trimmed) as RunEvent);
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

    case "turns:max": {
      const turns = events.filter((e) => e.type === "turn:start").length;
      const pass = turns <= assertion.maxTurns;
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
        if (e.type === "usage:record" && e.costUsd !== undefined) {
          totalCost += e.costUsd;
        }
      }
      const pass = totalCost <= assertion.maxUsd;
      return {
        assertion,
        pass,
        actual: totalCost,
        expected: assertion.maxUsd,
        message: pass
          ? undefined
          : `expected total cost <= $${assertion.maxUsd.toFixed(6)}, got $${totalCost.toFixed(6)}`,
      };
    }

    case "final:answer": {
      const lastAssistant = [...capturedMessages]
        .reverse()
        .find((m) => m.role === "assistant");
      const content = lastAssistant?.content ?? null;
      const failsContains =
        content !== null && assertion.contains !== undefined && !content.includes(assertion.contains);
      const failsMatches =
        content !== null && assertion.matches !== undefined && content !== assertion.matches;
      const pass = content !== null && !failsContains && !failsMatches;

      let message: string | undefined;
      if (!pass) {
        if (content === null) {
          message = "no assistant message captured";
        } else if (failsContains) {
          message = `expected final answer to contain "${assertion.contains}", got "${content}"`;
        } else {
          message = `expected final answer to match "${assertion.matches}", got "${content}"`;
        }
      }

      return {
        assertion,
        pass,
        actual: content,
        expected: {
          ...(assertion.contains !== undefined ? { contains: assertion.contains } : {}),
          ...(assertion.matches !== undefined ? { matches: assertion.matches } : {}),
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

export class EvalRunner {
  async runCase(evalCase: EvalCase): Promise<EvalCaseResult> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-eval-"));
    const journalPath = path.join(tmpDir, "journal.jsonl");

    try {
      const toolRuntime = new ToolRuntime();
      if (evalCase.tools) {
        for (const tool of evalCase.tools) {
          toolRuntime.register(tool);
        }
      }

      const scriptedProvider = new ScriptedProvider(evalCase.script);
      const capturingProvider = new CapturingProvider(scriptedProvider);

      const journal = new JsonlJournal(journalPath);

      const runId = `eval-${evalCase.name.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
      const userMessage = evalCase.userMessage ?? "Run this eval case";

      const agentLoop = new AgentLoop(
        capturingProvider,
        toolRuntime,
        journal,
        { maxTurns: evalCase.maxTurns ?? 10 },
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

      return { caseName: evalCase.name, pass, results };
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
    options: { concurrency?: number } = {},
  ): Promise<EvalSuiteResult> {
    const requested = options.concurrency ?? 1;
    const concurrency = Math.max(1, Math.min(cases.length || 1, Number.isInteger(requested) ? requested : 1));
    const caseResults: EvalCaseResult[] = new Array(cases.length);

    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= cases.length) return;
        const evalCase = cases[idx]!;
        try {
          caseResults[idx] = await this.runCase(evalCase);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          caseResults[idx] = {
            caseName: evalCase.name,
            pass: false,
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
      }
    };

    const workers = Array.from({ length: concurrency }, () => worker());
    await Promise.all(workers);

    const passedCases = caseResults.filter((c) => c.pass).length;
    const failedCases = caseResults.filter((c) => !c.pass).length;
    const totalAssertions = caseResults.reduce(
      (sum, c) => sum + c.results.length,
      0,
    );
    const passedAssertions = caseResults.reduce(
      (sum, c) => sum + c.results.filter((r) => r.pass).length,
      0,
    );
    const failedAssertions = totalAssertions - passedAssertions;

    const lines: string[] = [];
    lines.push(`Cases: ${passedCases}/${caseResults.length} passed`);
    for (const cr of caseResults) {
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
      cases: caseResults,
      totalCases: caseResults.length,
      passedCases,
      failedCases,
      totalAssertions,
      passedAssertions,
      failedAssertions,
      summary: lines.join("\n"),
    };
  }
}
