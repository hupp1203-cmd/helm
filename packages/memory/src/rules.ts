// packages/memory/src/rules.ts
import type { MemoryRule } from "./types.js";

const MAX_GLOB_LENGTH = 512;
const MAX_BRACE_EXPANSIONS = 16;

function expandBraces(pattern: string): string[] {
  const match = pattern.match(/\{([^{}]+)\}/);
  if (!match || match.index === undefined) return [pattern];
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice(match.index + match[0].length);
  const options = match[1]!.split(",").slice(0, MAX_BRACE_EXPANSIONS);
  const results: string[] = [];
  for (const opt of options) {
    for (const expanded of expandBraces(prefix + opt + suffix)) {
      results.push(expanded);
      if (results.length >= MAX_BRACE_EXPANSIONS) return results;
    }
  }
  return results;
}

function globToRegExp(pattern: string): RegExp {
  // Collapse redundant consecutive "**" segments to prevent catastrophic backtracking
  const collapsed = pattern.replace(/(\*\*\/)+/g, "**/").replace(/\*{3,}/g, "**");
  let regexStr = "";
  let i = 0;
  while (i < collapsed.length) {
    const c = collapsed[i]!;
    if (c === "*" && collapsed[i + 1] === "*") {
      if (collapsed[i + 2] === "/") {
        regexStr += "(?:.*/)?";
        i += 3;
      } else {
        regexStr += ".*";
        i += 2;
      }
    } else if (c === "*") {
      regexStr += "[^/]*";
      i++;
    } else if (c === "?") {
      regexStr += "[^/]";
      i++;
    } else if (c === "[") {
      const closeIdx = collapsed.indexOf("]", i + 1);
      if (closeIdx !== -1 && closeIdx > i + 1) {
        let content = collapsed.slice(i + 1, closeIdx);
        if (content.startsWith("!") || content.startsWith("^")) {
          content = "^" + content.slice(1);
        }
        regexStr += `[${content.replace(/\\/g, "\\\\")}]`;
        i = closeIdx + 1;
      } else {
        regexStr += "\\[";
        i++;
      }
    } else if (".+^${}()|\\".includes(c)) {
      regexStr += "\\" + c;
      i++;
    } else {
      regexStr += c;
      i++;
    }
  }
  return new RegExp(`^${regexStr}$`);
}

/** Glob matching (supports **, *, ?, [abc]/[!abc], and {a,b} braces). */
export function matchGlob(filePath: string, pattern: string): boolean {
  if (!pattern || pattern.length > MAX_GLOB_LENGTH) return false;
  const normalizedPath = filePath.replace(/\\/g, "/");
  const normalizedPattern = pattern.replace(/\\/g, "/");

  for (const variant of expandBraces(normalizedPattern)) {
    try {
      const regex = globToRegExp(variant);
      if (regex.test(normalizedPath)) return true;
      // Match trailing relative path when an absolute path is tested against a relative glob
      if (normalizedPath.startsWith("/") && !variant.startsWith("/") && !variant.startsWith("**/")) {
        const anyPrefix = globToRegExp(`**/${variant}`);
        if (anyPrefix.test(normalizedPath)) return true;
      }
    } catch {
      if (normalizedPath === variant) return true;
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
