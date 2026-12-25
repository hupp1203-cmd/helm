// packages/hooks/src/matcher.test.ts

import { describe, it, expect } from "vitest";
import { matchesTool, getMatchingRules, isSafeRegex } from "./matcher.js";
import type { HookConfig, HookEvent } from "./types.js";

describe("matcher", () => {
  describe("matchesTool", () => {
    it("matches when matcher is undefined", () => {
      expect(matchesTool(undefined, "bash")).toBe(true);
    });

    it("matches when matcher is empty string", () => {
      expect(matchesTool("", "bash")).toBe(true);
    });

    it("matches when matcher is *", () => {
      expect(matchesTool("*", "bash")).toBe(true);
    });

    it("matches exact string", () => {
      expect(matchesTool("bash", "bash")).toBe(true);
    });

    it("does not match different string", () => {
      expect(matchesTool("bash", "read")).toBe(false);
    });

    it("matches regex pattern", () => {
      expect(matchesTool("ba.*", "bash")).toBe(true);
    });

    it("does not match non-matching regex", () => {
      expect(matchesTool("^read$", "bash")).toBe(false);
    });

    it("handles invalid regex as literal match", () => {
      expect(matchesTool("[invalid", "bash")).toBe(false);
      expect(matchesTool("[invalid", "[invalid")).toBe(true);
    });

    it("falls back to literal match for patterns exceeding 256 chars", () => {
      const longPattern = "a".repeat(257);
      expect(matchesTool(longPattern, longPattern)).toBe(true);
      expect(matchesTool(longPattern, "a".repeat(256))).toBe(false);
    });

    it("rejects ReDoS patterns and falls back to fast literal match", () => {
      const redosPatterns = [
        "(a+)+$",
        "([a-z]+)*b",
        "(a?)+$",
        "(a|aa)+$",
        "(.|a)+$",
        "((a+)b)+",
        "(\\w+)\\1+",
        "a{1,1000}",
        ".*.*x",
        "a+a+x",
      ];
      const evilInput = `${"a".repeat(32)}!`;
      const start = performance.now();
      for (const pattern of redosPatterns) {
        expect(isSafeRegex(pattern)).toBe(false);
        expect(matchesTool(pattern, evilInput)).toBe(false);
        expect(matchesTool(pattern, pattern)).toBe(true);
      }
      expect(performance.now() - start).toBeLessThan(100);
    });

    it("allows safe realistic tool matcher regexes", () => {
      const safePatterns = [
        "^(read|write|edit)$",
        "^mcp__[a-z0-9_-]+__[a-z0-9_-]+$",
        "^mcp__fs_.*|^mcp__git_.*|^mcp__gh_.*",
        ".*edit.*",
        "[a-z+*()]+",
        "\\(a\\+\\)\\+",
        "^(foo|bar)+$",
        "^tool_v[0-9]{1,3}$",
      ];
      for (const pattern of safePatterns) {
        expect(isSafeRegex(pattern)).toBe(true);
      }
      expect(matchesTool("^(read|write|edit)$", "write")).toBe(true);
      expect(matchesTool("^mcp__[a-z0-9_-]+__[a-z0-9_-]+$", "mcp__github__search")).toBe(true);
      expect(matchesTool("^mcp__fs_.*|^mcp__git_.*|^mcp__gh_.*", "mcp__gh_pr")).toBe(true);
    });
  });

  describe("getMatchingRules", () => {
    const config: HookConfig = {
      hooks: {
        "pre:tool": [
          { matcher: "bash", handlers: [{ type: "command", command: "/a" }] },
          { matcher: ".*", handlers: [{ type: "command", command: "/b" }] },
        ],
        "post:tool": [
          { handlers: [{ type: "command", command: "/c" }] },
        ],
      },
    };

    it("returns matching rules for event + tool", () => {
      const rules = getMatchingRules(config, "pre:tool", "bash");
      expect(rules).toHaveLength(2);
    });

    it("returns only regex-matching rules for different tool", () => {
      const rules = getMatchingRules(config, "pre:tool", "read");
      expect(rules).toHaveLength(1);
      expect(rules[0]!.handlers[0]!.command).toBe("/b");
    });

    it("returns empty for event with no rules", () => {
      const rules = getMatchingRules(config, "session:start");
      expect(rules).toHaveLength(0);
    });

    it("returns all rules when no toolName (non-tool event)", () => {
      const rules = getMatchingRules(config, "post:tool");
      expect(rules).toHaveLength(1);
    });

    it("ignores Object.prototype keys safely without throwing", () => {
      expect(getMatchingRules(config, "toString" as HookEvent, "bash")).toEqual([]);
      expect(getMatchingRules(config, "constructor" as HookEvent, "bash")).toEqual([]);
      expect(getMatchingRules(config, "__proto__" as HookEvent, "bash")).toEqual([]);
    });
  });
});
