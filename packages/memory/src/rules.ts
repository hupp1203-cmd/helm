// packages/memory/src/rules.ts
import type { MemoryRule } from "./types.js";

const MAX_GLOB_LENGTH = 512;
const MAX_BRACE_EXPANSIONS = 32;

function expandBraces(pattern: string): string[] {
  // Only expand {...} that contains at least one comma so literal {id} paths stay intact
  const match = pattern.match(/\{([^{}]*,[^{}]*)\}/);
  if (!match || match.index === undefined) return [pattern];
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice(match.index + match[0].length);
  const options = match[1]!.split(",").slice(0, MAX_BRACE_EXPANSIONS);
  const results: string[] = [];
  const seen = new Set<string>();
  for (const opt of options) {
    for (const expanded of expandBraces(prefix + opt + suffix)) {
      if (!seen.has(expanded)) {
        seen.add(expanded);
        results.push(expanded);
        if (results.length >= MAX_BRACE_EXPANSIONS) return results;
      }
    }
  }
  return results;
}

type GlobToken =
  | { type: "globstar_dir" }
  | { type: "globstar" }
  | { type: "star" }
  | { type: "qmark" }
  | { type: "lit"; char: string }
  | { type: "class"; negated: boolean; chars: Set<string>; ranges: Array<[number, number]> };

function parseCharClass(
  pattern: string,
  startIdx: number,
): { token: GlobToken; nextIdx: number } | null {
  let idx = startIdx + 1;
  if (idx >= pattern.length) return null;

  let negated = false;
  if (pattern[idx] === "!" || pattern[idx] === "^") {
    negated = true;
    idx++;
  }

  // Empty class [] or [!] is treated as a literal '['
  if (idx >= pattern.length) return null;

  const chars = new Set<string>();
  const ranges: Array<[number, number]> = [];
  let hasAny = false;

  // A literal ']' as the very first item in the class is allowed
  if (pattern[idx] === "]") {
    chars.add("]");
    hasAny = true;
    idx++;
  }

  while (idx < pattern.length && pattern[idx] !== "]") {
    const ch = pattern[idx]!;
    if (
      idx + 2 < pattern.length &&
      pattern[idx + 1] === "-" &&
      pattern[idx + 2] !== "]"
    ) {
      const startCode = ch.charCodeAt(0);
      const endCode = pattern[idx + 2]!.charCodeAt(0);
      if (startCode <= endCode) {
        ranges.push([startCode, endCode]);
      } else {
        // Reversed range: treat characters literally
        chars.add(ch);
        chars.add("-");
        chars.add(pattern[idx + 2]!);
      }
      hasAny = true;
      idx += 3;
    } else {
      chars.add(ch);
      hasAny = true;
      idx++;
    }
  }

  if (idx >= pattern.length || pattern[idx] !== "]" || !hasAny) {
    return null;
  }

  return {
    token: { type: "class", negated, chars, ranges },
    nextIdx: idx + 1,
  };
}

function matchCharClass(
  token: Extract<GlobToken, { type: "class" }>,
  ch: string,
): boolean {
  let matched = token.chars.has(ch);
  if (!matched && token.ranges.length > 0) {
    const code = ch.charCodeAt(0);
    for (const [lo, hi] of token.ranges) {
      if (code >= lo && code <= hi) {
        matched = true;
        break;
      }
    }
  }
  return token.negated ? !matched : matched;
}

function tokenizeGlob(pattern: string): GlobToken[] {
  // Collapse redundant consecutive "**/" and "***"
  const collapsed = pattern.replace(/(\*\*\/)+/g, "**/").replace(/\*{3,}/g, "**");
  const tokens: GlobToken[] = [];
  let i = 0;

  while (i < collapsed.length) {
    const c = collapsed[i]!;
    if (c === "*" && collapsed[i + 1] === "*") {
      if (collapsed[i + 2] === "/") {
        tokens.push({ type: "globstar_dir" });
        i += 3;
      } else {
        tokens.push({ type: "globstar" });
        i += 2;
      }
    } else if (c === "*") {
      if (tokens[tokens.length - 1]?.type !== "star") {
        tokens.push({ type: "star" });
      }
      i++;
    } else if (c === "?") {
      tokens.push({ type: "qmark" });
      i++;
    } else if (c === "[") {
      const parsed = parseCharClass(collapsed, i);
      if (parsed) {
        tokens.push(parsed.token);
        i = parsed.nextIdx;
      } else {
        tokens.push({ type: "lit", char: "[" });
        i++;
      }
    } else {
      tokens.push({ type: "lit", char: c });
      i++;
    }
  }

  return tokens;
}

/** O(N * M) bottom-up DP glob matcher immune to ReDoS catastrophic backtracking. */
function matchSingleGlob(str: string, pattern: string): boolean {
  const tokens = tokenizeGlob(pattern);
  const n = str.length;
  const m = tokens.length;

  let next = new Uint8Array(n + 1);
  next[n] = 1;

  for (let pi = m - 1; pi >= 0; pi--) {
    const curr = new Uint8Array(n + 1);
    const tok = tokens[pi]!;

    switch (tok.type) {
      case "lit": {
        for (let si = n - 1; si >= 0; si--) {
          if (str[si] === tok.char && next[si + 1]) {
            curr[si] = 1;
          }
        }
        break;
      }
      case "qmark": {
        for (let si = n - 1; si >= 0; si--) {
          if (str[si] !== "/" && next[si + 1]) {
            curr[si] = 1;
          }
        }
        break;
      }
      case "class": {
        for (let si = n - 1; si >= 0; si--) {
          const ch = str[si]!;
          if (ch !== "/" && matchCharClass(tok, ch) && next[si + 1]) {
            curr[si] = 1;
          }
        }
        break;
      }
      case "star": {
        curr[n] = next[n]!;
        for (let si = n - 1; si >= 0; si--) {
          curr[si] = next[si]! || (str[si] !== "/" ? curr[si + 1]! : 0);
        }
        break;
      }
      case "globstar": {
        curr[n] = next[n]!;
        for (let si = n - 1; si >= 0; si--) {
          curr[si] = next[si]! || curr[si + 1]!;
        }
        break;
      }
      case "globstar_dir": {
        let hasSlashMatch = 0;
        curr[n] = next[n]!;
        for (let si = n - 1; si >= 0; si--) {
          if (str[si] === "/" && curr[si + 1]) {
            hasSlashMatch = 1;
          }
          curr[si] = next[si]! || hasSlashMatch;
        }
        break;
      }
    }

    next = curr;
  }

  return next[0] === 1;
}

function normalizePath(input: string): string {
  return input
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^(?:\.\/)+/, "");
}

function isAbsolutePath(normalized: string): boolean {
  return normalized.startsWith("/") || /^[a-zA-Z]:\//.test(normalized);
}

/** Glob matching (supports **, *, ?, [abc]/[!abc], and {a,b} braces). */
export function matchGlob(filePath: string, pattern: string): boolean {
  if (!filePath || !pattern || pattern.length > MAX_GLOB_LENGTH) return false;
  const normalizedPath = normalizePath(filePath);
  const normalizedPattern = normalizePath(pattern);
  if (!normalizedPath || !normalizedPattern) return false;

  const absPath = isAbsolutePath(normalizedPath);

  for (const variant of expandBraces(normalizedPattern)) {
    if (matchSingleGlob(normalizedPath, variant)) return true;
    // Match trailing relative path when an absolute path is tested against a relative glob
    if (absPath && !isAbsolutePath(variant) && !variant.startsWith("**/")) {
      if (matchSingleGlob(normalizedPath, `**/${variant}`)) return true;
    }
  }
  return false;
}

/** Check if a file path matches any of the glob patterns. If no globs, matches all. */
export function matchesGlobs(filePath: string, globs: string[]): boolean {
  if (globs.length === 0) return true;
  for (const glob of globs) {
    if (matchGlob(filePath, glob)) return true;
  }
  return false;
}

/** Filter rules that apply to a given file path. */
export function filterRulesForFile(rules: MemoryRule[], filePath: string): MemoryRule[] {
  return rules.filter((rule) => matchesGlobs(filePath, rule.globs));
}
