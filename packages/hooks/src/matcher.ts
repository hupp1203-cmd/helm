// packages/hooks/src/matcher.ts

import type { HookEvent, HookRule, HookConfig } from "./types.js";

const MAX_REGEX_LENGTH = 256;
const MAX_QUANTIFIER_BOUND = 64;
const MAX_UNBOUNDED_QUANTIFIERS = 4;
const MAX_UNBOUNDED_DOTS = 2;
const MAX_GROUP_DEPTH = 16;
const MAX_REGEX_CACHE_SIZE = 256;

const REGEX_META_RE = /[.\\[()^$*+?{|]/;

const compiledRegexCache = new Map<string, RegExp | null>();

interface GroupFrame {
  hasQuantifier: boolean;
  hasAlternation: boolean;
  branchStart: number;
  branches: string[];
  outerPrevUnbounded: boolean;
}

type AtomKind = "literal" | "dot" | "other" | "group";

interface LastAtom {
  kind: AtomKind;
  frame?: GroupFrame;
}

function areBranchesDisjointLiterals(branches: string[]): boolean {
  const firstChars = new Set<string>();
  for (const branch of branches) {
    if (branch.length === 0 || REGEX_META_RE.test(branch)) {
      return false;
    }
    const first = branch[0]!;
    if (firstChars.has(first)) {
      return false;
    }
    firstChars.add(first);
  }
  return true;
}

/**
 * Static linear-time check for common ReDoS constructs:
 * - Nested variable-length quantifiers (star-height >= 2), e.g. `(a+)+`, `(a?)+`
 * - Quantified non-disjoint alternations, e.g. `(a|aa)+`, `(.|a)+`
 * - Backreferences (`\1`..`\9`, `\k<name>`)
 * - Huge `{m,n}` repetition bounds
 * - Consecutive or excessive unbounded quantifiers (`.*.*`, `a+a+`)
 */
export function isSafeRegex(pattern: string): boolean {
  if (pattern.length > MAX_REGEX_LENGTH) return false;

  const groupStack: GroupFrame[] = [];
  let inCharClass = false;
  let lastAtom: LastAtom | null = null;
  let prevExprWasUnbounded = false;
  let unboundedCount = 0;
  let unboundedDotCount = 0;

  const setAtom = (atom: LastAtom) => {
    if (lastAtom !== null) {
      prevExprWasUnbounded = false;
    }
    lastAtom = atom;
  };

  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;

    if (ch === "\\") {
      if (i + 1 >= pattern.length) return false;
      const next = pattern[i + 1]!;
      if (!inCharClass) {
        if ((next >= "1" && next <= "9") || next === "k") {
          return false;
        }
        setAtom({ kind: /[dDsSwW]/.test(next) ? "other" : "literal" });
      }
      i += 2;
      continue;
    }

    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
        lastAtom = { kind: "other" };
      }
      i++;
      continue;
    }

    if (ch === "[") {
      if (lastAtom !== null) {
        prevExprWasUnbounded = false;
      }
      inCharClass = true;
      lastAtom = null;
      i++;
      continue;
    }

    if (ch === "(") {
      if (groupStack.length >= MAX_GROUP_DEPTH) return false;
      if (lastAtom !== null) {
        prevExprWasUnbounded = false;
      }
      let nextIdx = i + 1;
      if (pattern[nextIdx] === "?") {
        nextIdx++;
        if (pattern[nextIdx] === "<") {
          nextIdx++;
          if (pattern[nextIdx] === "=" || pattern[nextIdx] === "!") {
            nextIdx++;
          } else {
            const closeAngle = pattern.indexOf(">", nextIdx);
            if (closeAngle === -1) return false;
            nextIdx = closeAngle + 1;
          }
        } else if (
          pattern[nextIdx] === ":" ||
          pattern[nextIdx] === "=" ||
          pattern[nextIdx] === "!"
        ) {
          nextIdx++;
        }
      }
      groupStack.push({
        hasQuantifier: false,
        hasAlternation: false,
        branchStart: nextIdx,
        branches: [],
        outerPrevUnbounded: prevExprWasUnbounded,
      });
      lastAtom = null;
      prevExprWasUnbounded = false;
      i = nextIdx;
      continue;
    }

    if (ch === "|") {
      const top = groupStack[groupStack.length - 1];
      if (top) {
        top.branches.push(pattern.slice(top.branchStart, i));
        top.hasAlternation = true;
        top.branchStart = i + 1;
      } else {
        // Top-level alternation evaluates branches independently (additive, not multiplicative)
        unboundedCount = 0;
        unboundedDotCount = 0;
      }
      lastAtom = null;
      prevExprWasUnbounded = false;
      i++;
      continue;
    }

    if (ch === ")") {
      const frame = groupStack.pop();
      if (!frame) return false;
      frame.branches.push(pattern.slice(frame.branchStart, i));
      const parent = groupStack[groupStack.length - 1];
      if (parent && frame.hasQuantifier) {
        parent.hasQuantifier = true;
      }
      prevExprWasUnbounded = frame.outerPrevUnbounded;
      lastAtom = { kind: "group", frame };
      i++;
      continue;
    }

    // Check quantifiers: *, +, ?, or {m[,n]}
    let min = -1;
    let max = -1;
    let quantEnd = -1;

    if (ch === "*") {
      min = 0;
      max = Infinity;
      quantEnd = i + 1;
    } else if (ch === "+") {
      min = 1;
      max = Infinity;
      quantEnd = i + 1;
    } else if (ch === "?") {
      min = 0;
      max = 1;
      quantEnd = i + 1;
    } else if (ch === "{") {
      const braceMatch = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
      if (braceMatch) {
        min = Number.parseInt(braceMatch[1]!, 10);
        if (braceMatch[2] === undefined) {
          max = min;
        } else if (braceMatch[2] === "") {
          max = Infinity;
        } else {
          max = Number.parseInt(braceMatch[2], 10);
        }
        quantEnd = i + braceMatch[0].length;
      }
    }

    if (quantEnd !== -1) {
      if (!lastAtom) return false;
      if (min > MAX_QUANTIFIER_BOUND || (max !== Infinity && max > MAX_QUANTIFIER_BOUND)) {
        return false;
      }
      if (max < min) return false;

      // Consume optional lazy quantifier modifier
      if (pattern[quantEnd] === "?") {
        quantEnd++;
      }

      const isRepeat = max > 1;
      const isUnbounded = max === Infinity;
      const isVariableLength = min !== max;

      if (isUnbounded) {
        if (prevExprWasUnbounded) return false;
        unboundedCount++;
        if (unboundedCount > MAX_UNBOUNDED_QUANTIFIERS) return false;
        if (lastAtom.kind === "dot") {
          unboundedDotCount++;
          if (unboundedDotCount > MAX_UNBOUNDED_DOTS) return false;
        }
      }

      if (lastAtom.kind === "group" && lastAtom.frame && isRepeat) {
        if (lastAtom.frame.hasQuantifier) {
          return false;
        }
        if (lastAtom.frame.hasAlternation && !areBranchesDisjointLiterals(lastAtom.frame.branches)) {
          return false;
        }
      }

      const top = groupStack[groupStack.length - 1];
      if (top && isVariableLength) {
        top.hasQuantifier = true;
      }

      prevExprWasUnbounded = isUnbounded;
      lastAtom = null;
      i = quantEnd;
      continue;
    }

    if (ch === "^" || ch === "$") {
      lastAtom = null;
      prevExprWasUnbounded = false;
      i++;
      continue;
    }

    setAtom({ kind: ch === "." ? "dot" : "literal" });
    i++;
  }

  return !inCharClass && groupStack.length === 0;
}

function getCompiledRegex(matcher: string): RegExp | null {
  if (compiledRegexCache.has(matcher)) {
    return compiledRegexCache.get(matcher)!;
  }

  let compiled: RegExp | null = null;
  if (isSafeRegex(matcher)) {
    try {
      compiled = new RegExp(matcher);
    } catch {
      compiled = null;
    }
  }

  if (compiledRegexCache.size >= MAX_REGEX_CACHE_SIZE) {
    const oldestKey = compiledRegexCache.keys().next().value;
    if (oldestKey !== undefined) {
      compiledRegexCache.delete(oldestKey);
    }
  }
  compiledRegexCache.set(matcher, compiled);
  return compiled;
}

/**
 * Match tool name against a hook rule's matcher pattern.
 *
 * - Omitted, empty, or "*" matcher matches all tools
 * - Patterns longer than 256 chars, unsafe (ReDoS), or invalid regex fall back to literal matching
 * - Otherwise, treated as regex pattern
 */
export function matchesTool(matcher: string | undefined, toolName: string): boolean {
  if (!matcher || matcher === "*") return true;
  if (matcher.length > MAX_REGEX_LENGTH) return matcher === toolName;
  const regex = getCompiledRegex(matcher);
  if (!regex) return matcher === toolName;
  return regex.test(toolName);
}

/**
 * Get all matching hook rules for a given event and optional tool name.
 */
export function getMatchingRules(
  config: HookConfig,
  event: HookEvent,
  toolName?: string,
): HookRule[] {
  if (!config?.hooks || !Object.prototype.hasOwnProperty.call(config.hooks, event)) {
    return [];
  }
  const rules = config.hooks[event];
  if (!Array.isArray(rules)) return [];

  return rules.filter((rule) => {
    // Non-tool events (session:start, turn:start, etc.) don't use matcher
    if (toolName === undefined) return true;
    return matchesTool(rule.matcher, toolName);
  });
}
