import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryStore } from "./store.js";

function makeTmpDir(): string {
  const dir = join(tmpdir(), `helm-memory-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("MemoryStore", () => {
  let tmpDir: string;
  let userDir: string;
  let projectDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    userDir = join(tmpDir, "user");
    projectDir = join(tmpDir, "project");
    mkdirSync(userDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("loads empty when no files exist", () => {
    const store = new MemoryStore({ userDir, projectDir });
    const result = store.load();
    expect(result.instructions).toHaveLength(0);
    expect(result.auto).toHaveLength(0);
    expect(result.rules).toHaveLength(0);
    expect(result.totalLines).toBe(0);
    expect(result.errors).toHaveLength(0);
  });

  it("loads user.md as instruction memory", () => {
    writeFileSync(join(userDir, "user.md"), `---\ntype: instruction\n---\n\n## Preferences\n\nAlways respond in Chinese.\n`);
    const store = new MemoryStore({ userDir, projectDir });
    const result = store.load();
    expect(result.instructions.length).toBeGreaterThanOrEqual(1);
    const pref = result.instructions.find((e) => e.heading === "Preferences");
    expect(pref).toBeDefined();
    expect(pref!.content).toContain("Always respond in Chinese");
    expect(pref!.scope).toBe("user");
  });

  it("loads project.md as instruction memory", () => {
    writeFileSync(join(projectDir, "project.md"), `---\ntype: instruction\n---\n\n## Build\n\n- pnpm test\n`);
    const store = new MemoryStore({ userDir, projectDir });
    const result = store.load();
    expect(result.instructions.length).toBeGreaterThanOrEqual(1);
    const build = result.instructions.find((e) => e.heading === "Build");
    expect(build).toBeDefined();
    expect(build!.content).toContain("pnpm test");
    expect(build!.scope).toBe("project");
  });

  it("loads auto.md as auto memory", () => {
    writeFileSync(join(projectDir, "auto.md"), `---\ntype: auto\n---\n\n### discovery: 2026-07-12\n\nvitest fails without typecheck first.\n`);
    const store = new MemoryStore({ userDir, projectDir });
    const result = store.load();
    expect(result.auto.length).toBeGreaterThanOrEqual(1);
    expect(result.auto[0]!.content).toContain("vitest fails");
  });

  it("loads rules from rules/*.md", () => {
    mkdirSync(join(projectDir, "rules"), { recursive: true });
    writeFileSync(join(projectDir, "rules", "typescript.md"), `---\ndescription: TypeScript rules\nglobs: **/*.ts\n---\n\n- Use strict mode\n- Prefer interface over type\n`);
    const store = new MemoryStore({ userDir, projectDir });
    const result = store.load();
    expect(result.rules).toHaveLength(1);
    expect(result.rules[0]!.description).toBe("TypeScript rules");
    expect(result.rules[0]!.globs).toEqual(["**/*.ts"]);
    expect(result.rules[0]!.content).toContain("strict mode");
  });

  it("getInstructionText returns combined instructions", () => {
    writeFileSync(join(userDir, "user.md"), `---\ntype: instruction\n---\n\n## Pref\n\nChinese.\n`);
    writeFileSync(join(projectDir, "project.md"), `---\ntype: instruction\n---\n\n## Build\n\npnpm test.\n`);
    const store = new MemoryStore({ userDir, projectDir });
    const text = store.getInstructionText();
    expect(text).toContain("Chinese");
    expect(text).toContain("pnpm test");
  });

  it("getAutoText returns auto memory", () => {
    writeFileSync(join(projectDir, "auto.md"), `---\ntype: auto\n---\n\n### discovery\n\nFound something.\n`);
    const store = new MemoryStore({ userDir, projectDir });
    const text = store.getAutoText();
    expect(text).toContain("Found something");
  });

  it("getRulesForFile filters by glob", () => {
    mkdirSync(join(projectDir, "rules"), { recursive: true });
    writeFileSync(join(projectDir, "rules", "ts.md"), `---\ndescription: TS\nglobs: **/*.ts\n---\n\n- strict\n`);
    writeFileSync(join(projectDir, "rules", "py.md"), `---\ndescription: PY\nglobs: **/*.py\n---\n\n- pep8\n`);
    const store = new MemoryStore({ userDir, projectDir });
    const tsRules = store.getRulesForFile("src/index.ts");
    expect(tsRules).toHaveLength(1);
    expect(tsRules[0]!.description).toBe("TS");

    const pyRules = store.getRulesForFile("main.py");
    expect(pyRules).toHaveLength(1);
    expect(pyRules[0]!.description).toBe("PY");
  });

  it("search finds keyword in memory", () => {
    writeFileSync(join(projectDir, "project.md"), `---\ntype: instruction\n---\n\n## Build\n\nRun pnpm test to test.\n`);
    const store = new MemoryStore({ userDir, projectDir });
    const matches = store.search("pnpm");
    expect(matches.length).toBeGreaterThanOrEqual(1);
    expect(matches[0]!.match).toContain("pnpm test");
  });

  it("writeAutoMemory creates auto.md", () => {
    const store = new MemoryStore({ userDir, projectDir });
    store.writeAutoMemory({
      trigger: "discovery",
      content: "vitest needs typecheck first",
    });
    expect(existsSync(join(projectDir, "auto.md"))).toBe(true);
    const content = readFileSync(join(projectDir, "auto.md"), "utf-8");
    expect(content).toContain("vitest needs typecheck first");
    expect(content).toContain("type: auto");
  });

  it("writeAutoMemory appends to existing auto.md", () => {
    writeFileSync(join(projectDir, "auto.md"), `---\ntype: auto\n---\n\n### discovery: 2026-07-10\n\nOld entry.\n`);
    const store = new MemoryStore({ userDir, projectDir });
    store.writeAutoMemory({
      trigger: "correction",
      content: "New correction.",
    });
    const content = readFileSync(join(projectDir, "auto.md"), "utf-8");
    expect(content).toContain("Old entry");
    expect(content).toContain("New correction");
  });

  it("writeProjectInstruction creates project.md", () => {
    const store = new MemoryStore({ userDir, projectDir });
    store.writeProjectInstruction("pnpm install", "Build");
    expect(existsSync(join(projectDir, "project.md"))).toBe(true);
    const content = readFileSync(join(projectDir, "project.md"), "utf-8");
    expect(content).toContain("pnpm install");
    expect(content).toContain("## Build");
  });

  it("clear resets session cache", () => {
    writeFileSync(join(projectDir, "project.md"), `---\ntype: instruction\n---\n\n## Build\n\npnpm test.\n`);
    const store = new MemoryStore({ userDir, projectDir });
    store.load();
    store.clear("session");
    // After clear, load should re-read from disk
    const result = store.load();
    expect(result.instructions.length).toBeGreaterThanOrEqual(1);
  });

  it("clear project wipes auto.md", () => {
    writeFileSync(join(projectDir, "auto.md"), `---\ntype: auto\n---\n\n### discovery\n\nSomething.\n`);
    const store = new MemoryStore({ userDir, projectDir });
    store.clear("project");
    const content = readFileSync(join(projectDir, "auto.md"), "utf-8");
    expect(content).toBe("");
  });

  it("exportAll produces markdown", () => {
    writeFileSync(join(projectDir, "project.md"), `---\ntype: instruction\n---\n\n## Build\n\npnpm test.\n`);
    const store = new MemoryStore({ userDir, projectDir });
    const exported = store.exportAll();
    expect(exported).toContain("# Helm Memory Export");
    expect(exported).toContain("pnpm test");
  });

  it("importAll appends to project.md", () => {
    const store = new MemoryStore({ userDir, projectDir });
    store.importAll("## Imported\n\nSome imported content.\n");
    const content = readFileSync(join(projectDir, "project.md"), "utf-8");
    expect(content).toContain("Imported");
    expect(content).toContain("Some imported content");
  });

  it("summary returns counts", () => {
    writeFileSync(join(projectDir, "project.md"), `---\ntype: instruction\n---\n\n## Build\n\npnpm test.\n`);
    writeFileSync(join(projectDir, "auto.md"), `---\ntype: auto\n---\n\n### discovery\n\nSomething.\n`);
    const store = new MemoryStore({ userDir, projectDir });
    const s = store.summary();
    expect(s.instructions).toBeGreaterThanOrEqual(1);
    expect(s.auto).toBeGreaterThanOrEqual(1);
  });

  it("reports errors for malformed files", () => {
    writeFileSync(join(projectDir, "project.md"), "not a real markdown file with frontmatter");
    const store = new MemoryStore({ userDir, projectDir });
    const result = store.load();
    // Should still work - no frontmatter means it's treated as raw content
    expect(result.errors).toHaveLength(0);
  });

  it("respects maxChars limit", () => {
    const store = new MemoryStore({ userDir, projectDir, maxChars: 10 });
    writeFileSync(join(projectDir, "project.md"), `---\ntype: instruction\n---\n\n## Long\n\n${"x".repeat(100)}\n`);
    const result = store.load();
    const sizeError = result.errors.find((e) => e.error.includes("exceeds limit"));
    expect(sizeError).toBeDefined();
  });

  it("invalidate forces reload", () => {
    const store = new MemoryStore({ userDir, projectDir });
    const result1 = store.load();
    expect(result1.instructions).toHaveLength(0);

    writeFileSync(join(projectDir, "project.md"), `---\ntype: instruction\n---\n\n## New\n\nContent.\n`);
    store.invalidate();
    const result2 = store.load();
    expect(result2.instructions.length).toBeGreaterThanOrEqual(1);
  });

  it("parses YAML list and JSON array globs, loads user rules, and preserves fenced code headings", () => {
    mkdirSync(join(userDir, "rules"), { recursive: true });
    writeFileSync(
      join(userDir, "rules", "yaml.md"),
      "---\ndescription: YAML rule\nglobs:\n  - \"**/*.tsx\"\n  - \"src/**/*.{ts,js}\"\n---\nUse hooks.\n",
    );
    mkdirSync(join(projectDir, "rules"), { recursive: true });
    writeFileSync(
      join(projectDir, "rules", "json.md"),
      "---\ndescription: JSON rule\nglobs: [\"*.md\"]\n---\nKeep concise.\n",
    );
    writeFileSync(
      join(projectDir, "auto.md"),
      "## Note\n\n```md\n# Not a heading\n```\nAfter fence.\n",
    );
    const store = new MemoryStore({ userDir, projectDir });
    const loaded = store.load();
    expect(loaded.auto).toHaveLength(1);
    expect(loaded.auto[0]!.content).toContain("# Not a heading");
    expect(store.getRulesForFile("/repo/src/app/index.tsx")).toHaveLength(1);
    expect(store.getRulesForFile("README.md")).toHaveLength(1);
    expect(store.search("")).toEqual([]);
    expect(store.search("YAML rule")).toHaveLength(1);
  });

  it("round-trips exportAll and importAll losslessly across user/project instructions, auto, and rules", () => {
    writeFileSync(join(userDir, "user.md"), "---\ntype: instruction\n---\n\n## Tone\n\nBe concise.\n");
    writeFileSync(join(projectDir, "project.md"), "---\ntype: instruction\n---\n\n## Build\n\nRun pnpm build.\n");
    writeFileSync(join(projectDir, "auto.md"), "---\ntype: auto\n---\n\n### discovery: 2026-12-25\n\nUse Node 22.\n");
    mkdirSync(join(userDir, "rules"), { recursive: true });
    writeFileSync(
      join(userDir, "rules", "user-style.md"),
      "---\ndescription: \"User: style --> rule\"\nglobs: src/**/*.{ts,tsx}\n---\nPrefer const.\n",
    );
    mkdirSync(join(projectDir, "rules"), { recursive: true });
    writeFileSync(
      join(projectDir, "rules", "proj-docs.md"),
      "---\ndescription: Docs rule\nglobs: [\"**/*.md\"]\n---\nKeep docs short.\n",
    );

    const store1 = new MemoryStore({ userDir, projectDir });
    const exported = store1.exportAll();

    const userDir2 = join(tmpDir, "user2");
    const projectDir2 = join(tmpDir, "project2");
    const store2 = new MemoryStore({ userDir: userDir2, projectDir: projectDir2 });
    store2.importAll(exported);

    const loaded2 = store2.load();
    expect(loaded2.instructions.find((e) => e.scope === "user" && e.heading === "Tone")?.content).toBe("Be concise.");
    expect(loaded2.instructions.find((e) => e.scope === "project" && e.heading === "Build")?.content).toBe("Run pnpm build.");
    expect(loaded2.auto).toHaveLength(1);
    expect(loaded2.auto[0]!.content).toBe("Use Node 22.");
    expect(loaded2.rules).toHaveLength(2);
    const tsRule = loaded2.rules.find((r) => r.globs.includes("src/**/*.{ts,tsx}"));
    expect(tsRule?.description).toBe("User: style --> rule");
    expect(tsRule?.content).toBe("Prefer const.");
    expect(tsRule?.source.startsWith(join(userDir2, "rules"))).toBe(true);
    expect(store2.getRulesForFile("src/app/Button.tsx")).toHaveLength(1);
    expect(store2.getRulesForFile("README.md")).toHaveLength(1);

    // Sanitizes traversal filenames in imported rule metadata
    const maliciousExport = [
      "# Helm Memory Export",
      "",
      "## Rules",
      '<!-- rule:{"name":"../../escape.md","scope":"project","description":"Safe","globs":["*.ts"]} -->',
      "### Safe",
      "Body",
    ].join("\n");
    store2.importAll(maliciousExport);
    expect(existsSync(join(tmpDir, "escape.md"))).toBe(false);
    expect(existsSync(join(projectDir2, "rules", "escape.md"))).toBe(true);

    // Round-tripping an empty store produces no bogus entries
    const emptyStore = new MemoryStore({ userDir: join(tmpDir, "e1"), projectDir: join(tmpDir, "e2") });
    const emptyExport = emptyStore.exportAll();
    const targetEmpty = new MemoryStore({ userDir: join(tmpDir, "e3"), projectDir: join(tmpDir, "e4") });
    targetEmpty.importAll(emptyExport);
    expect(targetEmpty.load().instructions).toHaveLength(0);
  });

  it("supports clear scopes ('user', 'project', 'all', 'session') independently", () => {
    writeFileSync(join(userDir, "user.md"), "## U\n\nUser note.\n");
    mkdirSync(join(userDir, "rules"), { recursive: true });
    writeFileSync(join(userDir, "rules", "u.md"), "---\ndescription: U\nglobs: *.ts\n---\nBody\n");

    writeFileSync(join(projectDir, "project.md"), "## P\n\nProject note.\n");
    writeFileSync(join(projectDir, "auto.md"), "### discovery\n\nAuto note.\n");
    mkdirSync(join(projectDir, "rules"), { recursive: true });
    writeFileSync(join(projectDir, "rules", "p.md"), "---\ndescription: P\nglobs: *.md\n---\nBody\n");

    const store = new MemoryStore({ userDir, projectDir });
    expect(store.summary()).toMatchObject({ instructions: 2, auto: 1, rules: 2 });

    // Clear only user scope
    store.clear("user");
    const afterUserClear = store.load();
    expect(afterUserClear.instructions).toHaveLength(1);
    expect(afterUserClear.instructions[0]!.scope).toBe("project");
    expect(afterUserClear.auto).toHaveLength(1);
    expect(afterUserClear.rules).toHaveLength(1);
    expect(afterUserClear.rules[0]!.description).toBe("P");

    // Re-add user memory then clear only project scope
    writeFileSync(join(userDir, "user.md"), "## U2\n\nUser again.\n");
    store.invalidate();
    store.clear("project");
    const afterProjClear = store.load();
    expect(afterProjClear.instructions).toHaveLength(1);
    expect(afterProjClear.instructions[0]!.scope).toBe("user");
    expect(afterProjClear.auto).toHaveLength(0);
    expect(afterProjClear.rules).toHaveLength(0);

    // Clear all
    store.clear("all");
    expect(store.summary()).toMatchObject({ instructions: 0, auto: 0, rules: 0 });
  });

  it("deduplicates auto-memory entries and ignores blank writes", () => {
    const store = new MemoryStore({ userDir, projectDir });
    store.writeAutoMemory({ trigger: "discovery", content: "   " });
    expect(existsSync(join(projectDir, "auto.md"))).toBe(false);

    store.writeAutoMemory({
      trigger: "discovery",
      content: "Run pnpm build before test",
      context: "first time",
    });
    store.writeAutoMemory({
      trigger: "correction",
      content: "  run   PNPM build BEFORE test  ",
      context: "different context",
    });
    store.writeAutoMemory({
      trigger: "preference",
      content: "Prefer Vitest over Jest",
    });

    const loaded = store.load();
    expect(loaded.auto).toHaveLength(2);
    expect(loaded.auto[0]!.content).toContain("Run pnpm build before test");
    expect(loaded.auto[1]!.content).toContain("Prefer Vitest over Jest");
  });

  it("handles missing directories cleanly across read/write/clear/search operations", () => {
    const missingUser = join(tmpDir, "missing-user");
    const missingProject = join(tmpDir, "missing-project");
    const store = new MemoryStore({ userDir: missingUser, projectDir: missingProject });

    expect(store.load().errors).toEqual([]);
    expect(store.search("anything")).toEqual([]);
    expect(() => store.clear("all")).not.toThrow();
    expect(store.exportAll()).toContain("# Helm Memory Export");

    store.writeAutoMemory({ trigger: "discovery", content: "Auto creates missing dir" });
    expect(store.load().auto).toHaveLength(1);
  });

  it("handles regex metacharacters and case-insensitivity in search, brace globs, and CommonMark fences", () => {
    writeFileSync(
      join(projectDir, "project.md"),
      [
        "---",
        "type: instruction",
        "---",
        "",
        "## Edge Cases",
        "",
        "Inline ```code``` must not open a fence.",
        "Formula: a+b*(c[0])?$foo",
        "",
        "````md",
        "```ts",
        "# Inside 4-backtick fence",
        "```",
        "````",
        "",
        "## Edge Cases",
        "",
        "Second section with same heading.",
      ].join("\n"),
    );
    mkdirSync(join(projectDir, "rules"), { recursive: true });
    writeFileSync(
      join(projectDir, "rules", "brace.md"),
      "---\ndescription: Brace Globs\nglobs: src/**/*.{ts,tsx}, **/*.mjs\n---\nUse ESM.\n",
    );

    const store = new MemoryStore({ userDir, projectDir });
    const loaded = store.load();

    // Duplicate headings get distinct IDs, and inline backticks / 4-backtick fences don't swallow headings
    expect(loaded.instructions).toHaveLength(2);
    expect(loaded.instructions[0]!.id).not.toBe(loaded.instructions[1]!.id);
    expect(loaded.instructions[0]!.content).toContain("# Inside 4-backtick fence");

    // Brace glob in comma-separated scalar field is NOT split inside {ts,tsx}
    expect(loaded.rules[0]!.globs).toEqual(["src/**/*.{ts,tsx}", "**/*.mjs"]);
    expect(store.getRulesForFile("src/ui/App.tsx")).toHaveLength(1);
    expect(store.getRulesForFile("scripts/run.mjs")).toHaveLength(1);

    // Search escapes regex metacharacters literally and is case-insensitive
    expect(store.search("A+B*(C[0])?$FOO")).toHaveLength(1);
    expect(store.search("{ts,tsx}")).toHaveLength(1);
  });

  it("guards load() gracefully against oversized (>1MB), binary (NUL-byte), and symlink-escaping files", async () => {
    const { symlinkSync } = await import("node:fs");
    const outsideFile = join(tmpDir, "outside-secret.md");
    writeFileSync(outsideFile, "## Secret\n\nDo not read me.\n", "utf-8");

    // 1. Oversized (>1MB) user.md
    writeFileSync(join(userDir, "user.md"), "a".repeat(1024 * 1024 + 64), "utf-8");
    // 2. Binary (NUL-byte) project.md
    writeFileSync(join(projectDir, "project.md"), Buffer.from("## Bin\n\nhello\0world\n"));
    // 3. Symlink-escaping auto.md pointing outside projectDir
    symlinkSync(outsideFile, join(projectDir, "auto.md"));

    // 4. Rules dir with valid rule + escaping symlink rule + binary rule + oversized rule
    const rulesDir = join(projectDir, "rules");
    mkdirSync(rulesDir, { recursive: true });
    writeFileSync(
      join(rulesDir, "good.md"),
      "---\ndescription: Good Rule\nglobs: **/*.ts\n---\nAlways test.\n",
      "utf-8",
    );
    symlinkSync(outsideFile, join(rulesDir, "escape.md"));
    writeFileSync(join(rulesDir, "binary.md"), Buffer.from("---\ndescription: Bin\n---\n\0bad"));
    writeFileSync(join(rulesDir, "huge.md"), "z".repeat(1024 * 1024 + 16), "utf-8");

    // 5. Symlink-escaping user rules directory itself
    const outsideRulesDir = join(tmpDir, "outside-rules");
    mkdirSync(outsideRulesDir, { recursive: true });
    writeFileSync(join(outsideRulesDir, "leak.md"), "---\ndescription: Leak\n---\nNo\n");
    symlinkSync(outsideRulesDir, join(userDir, "rules"));

    const store = new MemoryStore({ userDir, projectDir });
    const loaded = store.load();

    // All bad files rejected cleanly without throwing; valid rule still loads
    expect(loaded.instructions).toHaveLength(0);
    expect(loaded.auto).toHaveLength(0);
    expect(loaded.rules).toHaveLength(1);
    expect(loaded.rules[0]!.description).toBe("Good Rule");

    const errorMsgs = loaded.errors.map((e) => e.error);
    expect(errorMsgs.some((m) => /exceeds maximum size/i.test(m))).toBe(true);
    expect(errorMsgs.some((m) => /binary/i.test(m))).toBe(true);
    expect(errorMsgs.some((m) => /symlink escapes/i.test(m))).toBe(true);
    expect(loaded.errors.length).toBeGreaterThanOrEqual(6);
  });

  it("writes atomically via tmp + rename leaving zero stray temp files and handles dangling symlinks cleanly", async () => {
    const { readdirSync, symlinkSync } = await import("node:fs");
    const store = new MemoryStore({ userDir, projectDir });

    store.writeProjectInstruction("Use strict TS", "Rules");
    store.writeAutoMemory({ trigger: "discovery", content: "Atomic write test" });
    store.writeProjectInstruction("Use Vitest", "Testing");

    const files = readdirSync(projectDir);
    expect(files.some((f) => f.includes(".tmp."))).toBe(false);
    expect(readFileSync(join(projectDir, "project.md"), "utf-8")).toContain("Use strict TS");
    expect(readFileSync(join(projectDir, "project.md"), "utf-8")).toContain("Use Vitest");

    // Dangling symlink in userDir reports error cleanly instead of crashing
    symlinkSync(join(tmpDir, "does-not-exist.md"), join(userDir, "user.md"));
    store.invalidate();
    const loaded = store.load();
    expect(loaded.errors.some((e) => /cannot be resolved/i.test(e.error))).toBe(true);
    expect(loaded.instructions.length).toBeGreaterThanOrEqual(2);
  });
});
