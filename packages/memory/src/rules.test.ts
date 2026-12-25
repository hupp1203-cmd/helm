import { describe, it, expect } from "vitest";
import { matchGlob, matchesGlobs, filterRulesForFile } from "./rules.js";
import type { MemoryRule } from "./types.js";

describe("matchGlob", () => {
  it("matches exact filename", () => {
    expect(matchGlob("src/index.ts", "src/index.ts")).toBe(true);
  });

  it("matches * wildcard", () => {
    expect(matchGlob("src/index.ts", "src/*.ts")).toBe(true);
    expect(matchGlob("src/index.js", "src/*.ts")).toBe(false);
  });

  it("matches ** wildcard", () => {
    expect(matchGlob("src/deep/nested/file.ts", "**/*.ts")).toBe(true);
    expect(matchGlob("file.ts", "**/*.ts")).toBe(true);
    expect(matchGlob("file.py", "**/*.ts")).toBe(false);
  });

  it("matches ? wildcard", () => {
    expect(matchGlob("file1.ts", "file?.ts")).toBe(true);
    expect(matchGlob("file12.ts", "file?.ts")).toBe(false);
  });

  it("handles Windows-style paths and drive prefixes", () => {
    expect(matchGlob("src\\index.ts", "src/*.ts")).toBe(true);
    expect(matchGlob("C:\\repo\\src\\index.ts", "src/*.ts")).toBe(true);
  });

  it("normalizes leading ./ and repeated slashes", () => {
    expect(matchGlob("./src/index.ts", "src/*.ts")).toBe(true);
    expect(matchGlob("src/index.ts", "./src/*.ts")).toBe(true);
    expect(matchGlob("src//index.ts", "src/*.ts")).toBe(true);
  });

  it("handles character classes safely without crossing path separators", () => {
    expect(matchGlob("file1.ts", "file[0-9].ts")).toBe(true);
    expect(matchGlob("filea.ts", "file[0-9].ts")).toBe(false);
    expect(matchGlob("ayb", "a[!x]b")).toBe(true);
    expect(matchGlob("axb", "a[!x]b")).toBe(false);
    // Negated class must NOT match '/'
    expect(matchGlob("a/b", "a[!x]b")).toBe(false);
    // Malformed / empty classes degrade safely to literal '['
    expect(matchGlob("a[!]b", "a[!]b")).toBe(true);
    expect(matchGlob("axb", "a[!]b")).toBe(false);
    expect(matchGlob("a[unclosed", "a[unclosed")).toBe(true);
  });

  it("expands comma braces while preserving literal {single} segments", () => {
    expect(matchGlob("src/App.tsx", "src/*.{ts,tsx}")).toBe(true);
    expect(matchGlob("src/App.js", "src/*.{ts,tsx}")).toBe(false);
    expect(matchGlob("routes/{id}/page.ts", "routes/{id}/*.ts")).toBe(true);
    expect(matchGlob("routes/id/page.ts", "routes/{id}/*.ts")).toBe(false);
    expect(matchGlob("a/c.ts", "{a,{b,c}}/{c,d}.ts")).toBe(true);
  });

  it("handles empty/oversized inputs and resists catastrophic backtracking (ReDoS)", () => {
    expect(matchGlob("", "*.ts")).toBe(false);
    expect(matchGlob("a.ts", "")).toBe(false);
    expect(matchGlob("a.ts", "a".repeat(600))).toBe(false);

    const start = Date.now();
    const evilPattern = "*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b";
    const evilInput = "a".repeat(60) + "c";
    expect(matchGlob(evilInput, evilPattern)).toBe(false);
    expect(matchGlob("a/".repeat(30) + "y", "**/*/**/*/**/*/**/*/**/*/x")).toBe(false);
    expect(Date.now() - start).toBeLessThan(200);
  });
});

describe("matchesGlobs", () => {
  it("returns true for empty globs (match all)", () => {
    expect(matchesGlobs("any/file.ts", [])).toBe(true);
  });

  it("matches against multiple patterns", () => {
    expect(matchesGlobs("file.ts", ["**/*.js", "**/*.ts"])).toBe(true);
    expect(matchesGlobs("file.py", ["**/*.js", "**/*.ts"])).toBe(false);
  });
});

describe("filterRulesForFile", () => {
  function makeRule(globs: string[]): MemoryRule {
    return { source: "test.md", description: "test", globs, content: "rule" };
  }

  it("filters rules by glob", () => {
    const rules = [makeRule(["**/*.ts"]), makeRule(["**/*.py"])];
    const filtered = filterRulesForFile(rules, "index.ts");
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.globs).toEqual(["**/*.ts"]);
  });

  it("includes rules with no globs", () => {
    const rules = [makeRule([])];
    const filtered = filterRulesForFile(rules, "any/file.txt");
    expect(filtered).toHaveLength(1);
  });
});
