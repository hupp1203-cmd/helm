import { describe, it, expect } from "vitest";
import {
  expandBraces,
  matchGlob,
  GitignoreMatcher,
  createReadTool,
  createWriteTool,
  createEditTool,
  createApplyPatchTool,
  createLsTool,
  createGlobTool,
  createGrepTool,
  registerFileTools,
  FILE_TOOL_RISK_LEVELS,
} from "./file-tools.js";
import { WorkspaceGuard } from "./workspace-guard.js";
import { ToolRuntime } from "./tool-runtime.js";
import { PermissionRuntime } from "./permission-runtime.js";
import { RiskLevel } from "@helm/core";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

function setupWorkspace(): { dir: string; guard: WorkspaceGuard } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-ft-"));
  const guard = new WorkspaceGuard(dir);
  return { dir, guard };
}

function cleanup(dir: string) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── read ──────────────────────────────────────────────────────────────────

describe("read tool", () => {
  it("reads an existing file", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "hello.txt"), "Hello\nWorld\n");
      const tool = createReadTool({ guard });
      const result = await tool.execute({ filePath: "hello.txt" });
      const parsed = JSON.parse(result);
      expect(parsed.content).toBe("Hello\nWorld\n");
      expect(parsed.totalLines).toBe(3);
      expect(parsed.path).toBe("hello.txt");
    } finally {
      cleanup(dir);
    }
  });

  it("returns error for non-existent file", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      const tool = createReadTool({ guard });
      const result = await tool.execute({ filePath: "nonexistent.txt" });
      expect(result).toContain("Error: file not found");
    } finally {
      cleanup(dir);
    }
  });

  it("supports offset and limit", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(
        path.join(dir, "nums.txt"),
        "1\n2\n3\n4\n5\n",
      );
      const tool = createReadTool({ guard });
      const result = await tool.execute({
        filePath: "nums.txt",
        offset: 2,
        limit: 2,
      });
      const parsed = JSON.parse(result);
      expect(parsed.content).toBe("2\n3");
      expect(parsed.totalLines).toBe(6); // trailing newline = 6th empty line
    } finally {
      cleanup(dir);
    }
  });

  it("rejects binary file", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      const buf = Buffer.alloc(10);
      buf[5] = 0; // null byte
      fs.writeFileSync(path.join(dir, "bin.bin"), buf);
      const tool = createReadTool({ guard });
      const result = await tool.execute({ filePath: "bin.bin" });
      expect(result).toContain("binary");
    } finally {
      cleanup(dir);
    }
  });

  it("rejects directory", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.mkdirSync(path.join(dir, "subdir"));
      const tool = createReadTool({ guard });
      const result = await tool.execute({ filePath: "subdir" });
      expect(result).toContain("not a file");
    } finally {
      cleanup(dir);
    }
  });
});

// ── write ─────────────────────────────────────────────────────────────────

describe("write tool", () => {
  it("creates a new file with content", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      const tool = createWriteTool({ guard });
      const result = await tool.execute({
        filePath: "out.txt",
        content: "new content",
      });
      const parsed = JSON.parse(result);
      expect(parsed.path).toBe("out.txt");
      expect(parsed.bytesWritten).toBeGreaterThan(0);

      const written = fs.readFileSync(path.join(dir, "out.txt"), "utf-8");
      expect(written).toBe("new content");
    } finally {
      cleanup(dir);
    }
  });

  it("overwrites an existing file", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "out.txt"), "original");
      const tool = createWriteTool({ guard });
      await tool.execute({ filePath: "out.txt", content: "replaced" });
      const written = fs.readFileSync(path.join(dir, "out.txt"), "utf-8");
      expect(written).toBe("replaced");
    } finally {
      cleanup(dir);
    }
  });

  it("auto-creates parent directories", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      const tool = createWriteTool({ guard });
      const result = await tool.execute({
        filePath: "deep/nested/file.txt",
        content: "deep",
      });
      const parsed = JSON.parse(result);
      expect(parsed.path).toBe("deep/nested/file.txt");
      expect(fs.existsSync(path.join(dir, "deep", "nested", "file.txt"))).toBe(true);
    } finally {
      cleanup(dir);
    }
  });

  it("rejects write outside workspace", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      const tool = createWriteTool({ guard });
      const result = await tool.execute({
        filePath: "../escape.txt",
        content: "bad",
      });
      expect(result).toContain("Workspace escape blocked");
    } finally {
      cleanup(dir);
    }
  });

  it("rejects directory path", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.mkdirSync(path.join(dir, "adir"));
      const tool = createWriteTool({ guard });
      const result = await tool.execute({
        filePath: "adir",
        content: "bad",
      });
      expect(result).toContain("is a directory");
    } finally {
      cleanup(dir);
    }
  });
});

// ── edit ──────────────────────────────────────────────────────────────────

describe("edit tool", () => {
  it("replaces a unique match", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "file.txt"), "Hello World");
      const tool = createEditTool({ guard });
      const result = await tool.execute({
        filePath: "file.txt",
        oldString: "World",
        newString: "Earth",
      });
      const parsed = JSON.parse(result);
      expect(parsed.replaced).toBe(true);
      expect(parsed.matchCount).toBe(1);

      const content = fs.readFileSync(path.join(dir, "file.txt"), "utf-8");
      expect(content).toBe("Hello Earth");
    } finally {
      cleanup(dir);
    }
  });

  it("rejects when oldString not found", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "file.txt"), "Hello World");
      const tool = createEditTool({ guard });
      const result = await tool.execute({
        filePath: "file.txt",
        oldString: "NotThere",
        newString: "X",
      });
      expect(result).toContain("string not found");
    } finally {
      cleanup(dir);
    }
  });

  it("rejects multiple matches without replaceAll", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(
        path.join(dir, "file.txt"),
        "foo bar foo baz foo",
      );
      const tool = createEditTool({ guard });
      const result = await tool.execute({
        filePath: "file.txt",
        oldString: "foo",
        newString: "qux",
      });
      expect(result).toContain("found 3 matches");
      expect(result).toContain("replaceAll");
    } finally {
      cleanup(dir);
    }
  });

  it("replaces all matches with replaceAll", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(
        path.join(dir, "file.txt"),
        "foo bar foo baz foo",
      );
      const tool = createEditTool({ guard });
      const result = await tool.execute({
        filePath: "file.txt",
        oldString: "foo",
        newString: "qux",
        replaceAll: true,
      });
      const parsed = JSON.parse(result);
      expect(parsed.replaced).toBe(true);
      expect(parsed.matchCount).toBe(3);

      const content = fs.readFileSync(path.join(dir, "file.txt"), "utf-8");
      expect(content).toBe("qux bar qux baz qux");
    } finally {
      cleanup(dir);
    }
  });

  it("returns file not found error", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      const tool = createEditTool({ guard });
      const result = await tool.execute({
        filePath: "nonexistent.txt",
        oldString: "x",
        newString: "y",
      });
      expect(result).toContain("file not found");
    } finally {
      cleanup(dir);
    }
  });
});

// ── ls ────────────────────────────────────────────────────────────────────

describe("ls tool", () => {
  it("lists directory contents", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "a.txt"), "a");
      fs.writeFileSync(path.join(dir, "b.txt"), "b");
      fs.mkdirSync(path.join(dir, "sub"));

      const tool = createLsTool({ guard });
      const result = await tool.execute({ dirPath: "." });
      const parsed = JSON.parse(result);
      expect(parsed.entries).toHaveLength(3);
      expect(parsed.path).toBe(".");

      const names = parsed.entries.map(
        (e: { name: string }) => e.name,
      );
      expect(names).toContain("a.txt");
      expect(names).toContain("b.txt");
      expect(names).toContain("sub");
    } finally {
      cleanup(dir);
    }
  });

  it("returns error for non-existent directory", async () => {
    const { guard } = setupWorkspace();
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "helm-ft2-"));
    try {
      const tool = createLsTool({ guard });
      const result = await tool.execute({ dirPath: "nope" });
      expect(result).toContain("directory not found");
    } finally {
      cleanup(dir2);
    }
  });

  it("returns error for file path", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "file.txt"), "data");
      const tool = createLsTool({ guard });
      const result = await tool.execute({ dirPath: "file.txt" });
      expect(result).toContain("not a directory");
    } finally {
      cleanup(dir);
    }
  });

  it("defaults to workspace root", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "x.txt"), "x");
      const tool = createLsTool({ guard });
      const result = await tool.execute({});
      const parsed = JSON.parse(result);
      expect(parsed.entries.length).toBeGreaterThanOrEqual(1);
    } finally {
      cleanup(dir);
    }
  });
});

// ── glob ──────────────────────────────────────────────────────────────────

describe("glob tool", () => {
  it("finds files by extension pattern", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "a.ts"), "ts");
      fs.writeFileSync(path.join(dir, "b.ts"), "ts");
      fs.writeFileSync(path.join(dir, "c.js"), "js");

      const tool = createGlobTool({ guard });
      const result = await tool.execute({ pattern: "*.ts" });
      const parsed = JSON.parse(result);
      expect(parsed.count).toBe(2);
      expect(parsed.matches).toContain("a.ts");
      expect(parsed.matches).toContain("b.ts");
    } finally {
      cleanup(dir);
    }
  });

  it("finds files recursively with **", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.mkdirSync(path.join(dir, "sub"));
      fs.writeFileSync(path.join(dir, "a.ts"), "a");
      fs.writeFileSync(path.join(dir, "sub", "b.ts"), "b");

      const tool = createGlobTool({ guard });
      const result = await tool.execute({ pattern: "**/*.ts" });
      const parsed = JSON.parse(result);
      expect(parsed.count).toBe(2);
    } finally {
      cleanup(dir);
    }
  });

  it("returns empty matches for no results", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      const tool = createGlobTool({ guard });
      const result = await tool.execute({ pattern: "*.xyz" });
      const parsed = JSON.parse(result);
      expect(parsed.count).toBe(0);
      expect(parsed.matches).toEqual([]);
    } finally {
      cleanup(dir);
    }
  });

  it("respects dirPath option", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.mkdirSync(path.join(dir, "lib"));
      fs.writeFileSync(path.join(dir, "root.ts"), "root");
      fs.writeFileSync(path.join(dir, "lib", "lib.ts"), "lib");

      const tool = createGlobTool({ guard });
      const result = await tool.execute({
        pattern: "*.ts",
        dirPath: "lib",
      });
      const parsed = JSON.parse(result);
      expect(parsed.count).toBe(1);
      expect(parsed.matches).toContain("lib/lib.ts");
    } finally {
      cleanup(dir);
    }
  });
});

// ── registerFileTools ─────────────────────────────────────────────────────

describe("registerFileTools", () => {
  it("registers all 9 tools on ToolRuntime", () => {
    const tr = new ToolRuntime();
    const { dir } = setupWorkspace();
    try {
      const guard = registerFileTools(tr, dir);
      expect(guard).toBeInstanceOf(WorkspaceGuard);
      expect(tr.has("read")).toBe(true);
      expect(tr.has("write")).toBe(true);
      expect(tr.has("edit")).toBe(true);
      expect(tr.has("multi_edit")).toBe(true);
      expect(tr.has("delete_file")).toBe(true);
      expect(tr.has("apply_patch")).toBe(true);
      expect(tr.has("ls")).toBe(true);
      expect(tr.has("glob")).toBe(true);
      expect(tr.has("grep")).toBe(true);
      expect(tr.list()).toHaveLength(9);
    } finally {
      cleanup(dir);
    }
  });

  it("integrated with AgentLoop — read and write via tool calls", async () => {
    // Import dynamically to avoid circular
    const { ScriptedProvider } = await import("./scripted-provider.js");
    const { AgentLoop } = await import("./agent-loop.js");
    const { JsonlJournal } = await import("@helm/core");
    const { mkdtemp, readFile, rm } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");

    const dir = await mkdtemp(join(tmpdir(), "helm-ft-int-"));
    const journalPath = join(dir, "journal.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();

    const tr = new ToolRuntime();
    const guard = registerFileTools(tr, dir);

    // First turn: write a file, second turn: read it back
    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "writing file",
        toolCalls: [
          {
            id: "1",
            name: "write",
            args: { filePath: "hello.txt", content: "Hello from agent" },
          },
        ],
      },
      {
        role: "assistant",
        content: "reading file",
        toolCalls: [
          {
            id: "2",
            name: "read",
            args: { filePath: "hello.txt" },
          },
        ],
      },
      { role: "assistant", content: "All done!" },
    ]);

    const loop = new AgentLoop(provider, tr, journal, { maxTurns: 5 });
    const result = await loop.run("int-test", "Write and read a file");
    await journal.close();

    expect(result.exitCode).toBe(0);

    const events = (await readFile(journalPath, "utf-8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    const writeCalls = events.filter(
      (e: { type: string; toolName?: string }) =>
        e.type === "tool:call" && e.toolName === "write",
    );
    const readCalls = events.filter(
      (e: { type: string; toolName?: string }) =>
        e.type === "tool:call" && e.toolName === "read",
    );
    expect(writeCalls.length).toBe(1);
    expect(readCalls.length).toBe(1);

    // Verify the file actually exists
    const { stat } = await import("node:fs/promises");
    const fileStat = await stat(join(dir, "hello.txt"));
    expect(fileStat.isFile()).toBe(true);

    // clean up the workspace dir — use native fs for sync
    const { rmSync } = await import("node:fs");
    rmSync(dir, { recursive: true, force: true });
  });

  it("tool blocked by PermissionRuntime is denied", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      const pr = new PermissionRuntime();
      pr.deny({
        pattern: "write",
        riskLevel: RiskLevel.HIGH,
        description: "no writes allowed",
      });

      const tr = new ToolRuntime(pr);
      registerFileTools(tr, dir);

      const result = await tr.execute("write", {
        filePath: "test.txt",
        content: "blocked",
      });
      expect(result).toContain("permission denied");
      expect(result).toContain("no writes allowed");
    } finally {
      cleanup(dir);
    }
  });

  it("edit preserves literal $&, $$, $', and $` replacement patterns", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      const file = path.join(dir, "dollars.txt");
      fs.writeFileSync(file, "TOKEN = placeholder\n", "utf-8");
      const tr = new ToolRuntime();
      registerFileTools(tr, dir);

      const res = await tr.execute("edit", {
        filePath: "dollars.txt",
        oldString: "placeholder",
        newString: "$$ $& $' $`",
      });
      expect(JSON.parse(res).replaced).toBe(true);
      expect(fs.readFileSync(file, "utf-8")).toBe("TOKEN = $$ $& $' $`\n");
    } finally {
      cleanup(dir);
    }
  });

  it("write and edit require content/newString explicitly", async () => {
    const { dir } = setupWorkspace();
    try {
      const file = path.join(dir, "existing.txt");
      fs.writeFileSync(file, "keep me", "utf-8");
      const tr = new ToolRuntime();
      registerFileTools(tr, dir);

      expect(await tr.execute("write", { filePath: "existing.txt" })).toContain("content is required");
      expect(fs.readFileSync(file, "utf-8")).toBe("keep me");
      expect(await tr.execute("edit", { filePath: "existing.txt", oldString: "keep" })).toContain("newString is required");
      expect(fs.readFileSync(file, "utf-8")).toBe("keep me");
    } finally {
      cleanup(dir);
    }
  });

  it("read validates offset/limit and handles empty files", async () => {
    const { dir } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "empty.txt"), "", "utf-8");
      const tr = new ToolRuntime();
      registerFileTools(tr, dir);

      expect(JSON.parse(await tr.execute("read", { filePath: "empty.txt" })).totalLines).toBe(0);
      expect(await tr.execute("read", { filePath: "empty.txt", offset: 0 })).toContain("positive integer");
      expect(await tr.execute("read", { filePath: "empty.txt", limit: -1 })).toContain("non-negative integer");
    } finally {
      cleanup(dir);
    }
  });

  it("glob ** matches regular files and survives circular symlinks", async () => {
    const { dir } = setupWorkspace();
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(path.join(dir, "root.ts"), "export const a = 1;");
      fs.writeFileSync(path.join(dir, "src", "sub.ts"), "export const b = 2;");
      fs.symlinkSync(dir, path.join(dir, "loop"));

      const tr = new ToolRuntime();
      registerFileTools(tr, dir);

      const res = JSON.parse(await tr.execute("glob", { pattern: "**" }));
      expect(res.matches).toContain("root.ts");
      expect(res.matches).toContain(path.join("src", "sub.ts"));
    } finally {
      cleanup(dir);
    }
  });

  it("grep searches regex and literal matches with glob and contextLines", async () => {
    const { dir } = setupWorkspace();
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src", "a.ts"), "line1\nconst foo = 1;\nline3\n");
      fs.writeFileSync(path.join(dir, "src", "b.md"), "const foo = ignored;\n");
      fs.writeFileSync(path.join(dir, "src", "lit.ts"), "price is $10.00\n");

      const tr = new ToolRuntime();
      registerFileTools(tr, dir);

      const regexRes = JSON.parse(await tr.execute("grep", {
        pattern: "const\\s+FOO",
        glob: "*.ts",
        caseInsensitive: true,
        contextLines: 1,
      }));
      expect(regexRes.count).toBe(1);
      expect(regexRes.matches[0]).toMatchObject({
        file: path.join("src", "a.ts"),
        line: 2,
        text: "const foo = 1;",
        contextBefore: ["line1"],
        contextAfter: ["line3"],
      });

      const litRes = JSON.parse(await tr.execute("grep", {
        pattern: "$10.00",
        literal: true,
      }));
      expect(litRes.count).toBe(1);
      expect(litRes.matches[0].file).toBe(path.join("src", "lit.ts"));
    } finally {
      cleanup(dir);
    }
  });

  it("multi_edit applies sequential edits atomically and rolls back on failure", async () => {
    const { dir } = setupWorkspace();
    try {
      const target = path.join(dir, "code.ts");
      fs.writeFileSync(target, "const a = 1;\nconst b = 2;\nconst dup = 1;\nconst dup = 1;\n", "utf-8");

      const tr = new ToolRuntime();
      registerFileTools(tr, dir);

      // Fail on second edit -> first edit must NOT be written
      const failRes = await tr.execute("multi_edit", {
        filePath: "code.ts",
        edits: [
          { oldString: "const a = 1;", newString: "const a = 10;" },
          { oldString: "missing line", newString: "nope" },
        ],
      });
      expect(failRes).toContain("no changes written");
      expect(fs.readFileSync(target, "utf-8")).toContain("const a = 1;");

      // Ambiguous edit without replaceAll must fail atomically
      const ambigRes = await tr.execute("multi_edit", {
        filePath: "code.ts",
        edits: [{ oldString: "const dup = 1;", newString: "const dup = 2;" }],
      });
      expect(ambigRes).toContain("multiple locations");

      // Valid batch succeeds once atomically
      const okRes = JSON.parse(
        await tr.execute("multi_edit", {
          filePath: "code.ts",
          edits: [
            { oldString: "const a = 1;", newString: "const a = 10;" },
            { oldString: "const b = 2;", newString: "const b = 20;" },
            { oldString: "const dup = 1;", newString: "const dup = 9;", replaceAll: true },
          ],
        }),
      );
      expect(okRes).toEqual({ path: "code.ts", editsApplied: 3, totalReplacements: 4 });
      expect(fs.readFileSync(target, "utf-8")).toBe("const a = 10;\nconst b = 20;\nconst dup = 9;\nconst dup = 9;\n");
    } finally {
      cleanup(dir);
    }
  });

  it("delete_file deletes files, symlinks safely, guards root and non-empty directories", async () => {
    const { dir } = setupWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-outside-"));
    try {
      const target = path.join(dir, "temp.txt");
      const subDir = path.join(dir, "sub");
      const nested = path.join(subDir, "inside.txt");
      fs.writeFileSync(target, "bye", "utf-8");
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(nested, "keep", "utf-8");

      const outsideFile = path.join(outsideDir, "secret.txt");
      fs.writeFileSync(outsideFile, "untouched", "utf-8");
      fs.symlinkSync(outsideFile, path.join(dir, "ext-link"));

      const innerLinkTarget = path.join(dir, "target.txt");
      fs.writeFileSync(innerLinkTarget, "keep target", "utf-8");
      fs.symlinkSync(innerLinkTarget, path.join(dir, "in-link"));

      const tr = new ToolRuntime();
      registerFileTools(tr, dir);

      // Refuses deleting workspace root
      expect(await tr.execute("delete_file", { filePath: "." })).toContain("workspace root");
      // Blocks symlink pointing outside workspace
      expect(await tr.execute("delete_file", { filePath: "ext-link" })).toContain("Workspace escape blocked");
      // Deletes in-workspace symlink without deleting target
      const linkRes = JSON.parse(await tr.execute("delete_file", { filePath: "in-link" }));
      expect(linkRes.type).toBe("symlink");
      expect(fs.existsSync(innerLinkTarget)).toBe(true);
      // Refuses non-empty dir without recursive: true
      expect(await tr.execute("delete_file", { filePath: "sub" })).toContain("not empty");
      // Deletes recursively when requested
      const dirRes = JSON.parse(await tr.execute("delete_file", { filePath: "sub", recursive: true }));
      expect(dirRes.type).toBe("directory");
      expect(fs.existsSync(subDir)).toBe(false);
      // Deletes regular file
      const fileRes = JSON.parse(await tr.execute("delete_file", { filePath: "temp.txt" }));
      expect(fileRes.type).toBe("file");
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      cleanup(dir);
      cleanup(outsideDir);
    }
  });

  it("grep sets truncated=false when total matches equal maxResults even with trailing non-matching lines", async () => {
    const { dir } = setupWorkspace();
    try {
      fs.writeFileSync(
        path.join(dir, "sample.txt"),
        "match 1\nmatch 2\nno hit 3\nno hit 4\n",
        "utf-8",
      );
      const tr = new ToolRuntime();
      registerFileTools(tr, dir);

      const exact = JSON.parse(
        await tr.execute("grep", { pattern: "match", maxResults: 2 }),
      );
      expect(exact.count).toBe(2);
      expect(exact.truncated).toBe(false);

      const capped = JSON.parse(
        await tr.execute("grep", { pattern: "match", maxResults: 1 }),
      );
      expect(capped.count).toBe(1);
      expect(capped.truncated).toBe(true);
    } finally {
      cleanup(dir);
    }
  });
});

// ── ReDoS-proof DP glob matcher & brace expansion ─────────────────────────

describe("DP glob matcher and brace expansion", () => {
  it("expands simple, nested, and sequential brace groups with cap safety", () => {
    expect(expandBraces("*.{ts,tsx}")).toEqual(["*.ts", "*.tsx"]);
    expect(expandBraces("src/{a,{b,c}}.{ts,js}")).toEqual([
      "src/a.ts",
      "src/a.js",
      "src/b.ts",
      "src/b.js",
      "src/c.ts",
      "src/c.js",
    ]);
    // Braces without commas stay literal
    expect(expandBraces("file{only}.txt")).toEqual(["file{only}.txt"]);
    // Exponential brace bomb stays capped
    const bomb = "{a,b}".repeat(20);
    const expanded = expandBraces(bomb, 16);
    expect(expanded.length).toBeLessThanOrEqual(16);
  });

  it("matches *, **, **/, ?, character classes, and {a,b} accurately", () => {
    expect(matchGlob("*.{ts,tsx}", "index.ts")).toBe(true);
    expect(matchGlob("*.{ts,tsx}", "App.tsx")).toBe(true);
    expect(matchGlob("*.{ts,tsx}", "App.js")).toBe(false);
    expect(matchGlob("a/**/b.ts", "a/b.ts")).toBe(true);
    expect(matchGlob("a/**/b.ts", "a/x/y/b.ts")).toBe(true);
    expect(matchGlob("a/**/b.ts", "a/xb.ts")).toBe(false);
    expect(matchGlob("**/foo.ts", "foo.ts")).toBe(true);
    expect(matchGlob("**/foo.ts", "dir/foo.ts")).toBe(true);
    expect(matchGlob("**/foo.ts", "barfoo.ts")).toBe(false);
    expect(matchGlob("file-[0-9]?.txt", "file-7a.txt")).toBe(true);
    expect(matchGlob("file-[!0-9].txt", "file-a.txt")).toBe(true);
    expect(matchGlob("file-[!0-9].txt", "file-5.txt")).toBe(false);
    expect(matchGlob("*.ts", "dir/a.ts")).toBe(false);
  });

  it("is ReDoS-proof on adversarial multi-wildcard inputs", () => {
    const pattern = "*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b";
    const target = "a".repeat(120) + "c";
    const t0 = Date.now();
    expect(matchGlob(pattern, target)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(100);
  });

  it("glob tool supports {a,b} brace expansion in file names and directories", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
      fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src", "a.ts"), "");
      fs.writeFileSync(path.join(dir, "src", "b.tsx"), "");
      fs.writeFileSync(path.join(dir, "lib", "c.js"), "");
      fs.writeFileSync(path.join(dir, "docs", "d.ts"), "");

      const tool = createGlobTool({ guard });
      const res = JSON.parse(
        await tool.execute({ pattern: "{src,lib}/**/*.{ts,tsx,js}" }),
      );
      expect(res.matches).toEqual(["lib/c.js", "src/a.ts", "src/b.tsx"]);
    } finally {
      cleanup(dir);
    }
  });
});

// ── .gitignore support ────────────────────────────────────────────────────

describe(".gitignore support in glob and grep", () => {
  it("parses comments, blank lines, negations, dir-only, and anchored rules", () => {
    const gi = GitignoreMatcher.fromContent(`
# comment
*.log
!important.log
build/
/root-only.txt
docs/*.tmp
`);
    expect(gi.isIgnored("app.log", false)).toBe(true);
    expect(gi.isIgnored("sub/app.log", false)).toBe(true);
    expect(gi.isIgnored("important.log", false)).toBe(false);
    expect(gi.isIgnored("sub/important.log", false)).toBe(false);
    expect(gi.isIgnored("build", true)).toBe(true);
    expect(gi.isIgnored("build/out.js", false)).toBe(true);
    expect(gi.isIgnored("src/build", false)).toBe(false); // file named build, not dir
    expect(gi.isIgnored("root-only.txt", false)).toBe(true);
    expect(gi.isIgnored("sub/root-only.txt", false)).toBe(false);
    expect(gi.isIgnored("docs/a.tmp", false)).toBe(true);
    expect(gi.isIgnored("other/docs/a.tmp", false)).toBe(false);
  });

  it("glob and grep respect root .gitignore by default and allow includeIgnored / respectGitignore=false", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(
        path.join(dir, ".gitignore"),
        "# ignore logs and build output\n*.log\n!keep.log\nbuild/\n",
      );
      fs.mkdirSync(path.join(dir, "build"), { recursive: true });
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(path.join(dir, "debug.log"), "NEEDLE in debug\n");
      fs.writeFileSync(path.join(dir, "keep.log"), "NEEDLE in keep\n");
      fs.writeFileSync(path.join(dir, "build", "bundle.js"), "NEEDLE in build\n");
      fs.writeFileSync(path.join(dir, "src", "app.ts"), "NEEDLE in src\n");

      const globTool = createGlobTool({ guard });
      const grepTool = createGrepTool({ guard });

      // Default: respects .gitignore
      const gDefault = JSON.parse(await globTool.execute({ pattern: "**/*" }));
      expect(gDefault.matches).toContain(path.join("src", "app.ts"));
      expect(gDefault.matches).toContain("keep.log");
      expect(gDefault.matches).not.toContain("debug.log");
      expect(gDefault.matches).not.toContain(path.join("build", "bundle.js"));

      // includeIgnored: true bypasses .gitignore
      const gAll = JSON.parse(
        await globTool.execute({ pattern: "**/*", includeIgnored: true }),
      );
      expect(gAll.matches).toContain("debug.log");
      expect(gAll.matches).toContain(path.join("build", "bundle.js"));

      // respectGitignore: false also bypasses .gitignore
      const gNoGi = JSON.parse(
        await globTool.execute({ pattern: "**/*", respectGitignore: false }),
      );
      expect(gNoGi.matches).toContain("debug.log");

      // grep default respects .gitignore
      const grepDefault = JSON.parse(await grepTool.execute({ pattern: "NEEDLE" }));
      const defaultFiles = grepDefault.matches.map((m: { file: string }) => m.file);
      expect(defaultFiles).toEqual(["keep.log", path.join("src", "app.ts")]);

      // grep includeIgnored: true searches ignored files too
      const grepAll = JSON.parse(
        await grepTool.execute({ pattern: "NEEDLE", includeIgnored: true }),
      );
      const allFiles = grepAll.matches.map((m: { file: string }) => m.file);
      expect(allFiles).toContain("debug.log");
      expect(allFiles).toContain(path.join("build", "bundle.js"));
    } finally {
      cleanup(dir);
    }
  });
});

// ── read withLineNumbers & edit fuzzy hints & grep filesOnly ──────────────

describe("Sprint 2 read, edit, and grep enhancements", () => {
  it("read formats 1-indexed line numbers when withLineNumbers is true and stays raw by default", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "lines.txt"), "alpha\nbeta\ngamma\ndelta");
      const tool = createReadTool({ guard });

      const raw = JSON.parse(await tool.execute({ filePath: "lines.txt" }));
      expect(raw.content).toBe("alpha\nbeta\ngamma\ndelta");

      const numbered = JSON.parse(
        await tool.execute({ filePath: "lines.txt", withLineNumbers: true }),
      );
      expect(numbered.content).toBe("1: alpha\n2: beta\n3: gamma\n4: delta");

      const sliced = JSON.parse(
        await tool.execute({
          filePath: "lines.txt",
          offset: 2,
          limit: 2,
          withLineNumbers: true,
        }),
      );
      expect(sliced.content).toBe("2: beta\n3: gamma");
    } finally {
      cleanup(dir);
    }
  });

  it("edit provides closest whitespace-normalized or fuzzy line range hint when oldString is not found", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(
        path.join(dir, "code.ts"),
        [
          "export function add(a: number, b: number) {",
          "    const total = a + b;",
          "    return total;",
          "}",
          "",
          "export function greet(name: string) {",
          "    return `Hello, ${name}!`;",
          "}",
        ].join("\n"),
      );
      const tool = createEditTool({ guard });

      // Wrong indentation (2 spaces instead of 4)
      const wsMiss = await tool.execute({
        filePath: "code.ts",
        oldString: "  const total = a + b;\n  return total;",
        newString: "    return a + b;",
      });
      expect(wsMiss).toContain("string not found");
      expect(wsMiss).toContain("Closest match near lines 2-3:");
      expect(wsMiss).toContain("2:     const total = a + b;");

      // Small typo in identifier/literal
      const typoMiss = await tool.execute({
        filePath: "code.ts",
        oldString: "    return `Hi, ${name}!`;",
        newString: "    return `Hey, ${name}!`;",
      });
      expect(typoMiss).toContain("string not found");
      expect(typoMiss).toContain("Closest match near lines 7-7:");

      // Completely unrelated text produces no false hint
      const unrelated = await tool.execute({
        filePath: "code.ts",
        oldString: "ZZZZ_COMPLETELY_UNRELATED_12345",
        newString: "x",
      });
      expect(unrelated).toBe('Error: string not found in "code.ts"');
    } finally {
      cleanup(dir);
    }
  });

  it("grep supports filesOnly with deduplicated paths, match counts, truncation, and brace globs", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src", "a.ts"), "foo 1\nbar\nfoo 2\nfoo 3\n");
      fs.writeFileSync(path.join(dir, "src", "b.tsx"), "foo only once\n");
      fs.writeFileSync(path.join(dir, "src", "c.md"), "foo in markdown\n");

      const tool = createGrepTool({ guard });

      const filesRes = JSON.parse(
        await tool.execute({
          pattern: "foo",
          glob: "*.{ts,tsx}",
          filesOnly: true,
        }),
      );
      expect(filesRes.filesOnly).toBe(true);
      expect(filesRes.count).toBe(2);
      expect(filesRes.totalMatches).toBe(4);
      expect(filesRes.truncated).toBe(false);
      expect(filesRes.files).toEqual([
        { file: path.join("src", "a.ts"), matchCount: 3 },
        { file: path.join("src", "b.tsx"), matchCount: 1 },
      ]);

      const capped = JSON.parse(
        await tool.execute({
          pattern: "foo",
          filesOnly: true,
          maxResults: 1,
        }),
      );
      expect(capped.count).toBe(1);
      expect(capped.truncated).toBe(true);
    } finally {
      cleanup(dir);
    }
  });
});

// ── apply_patch (atomic multi-file unified diff) ──────────────────────────

describe("apply_patch tool", () => {
  it("has RiskLevel.HIGH metadata", () => {
    const { dir, guard } = setupWorkspace();
    try {
      const tool = createApplyPatchTool({ guard });
      expect(tool.riskLevel).toBe(RiskLevel.HIGH);
      expect(FILE_TOOL_RISK_LEVELS.apply_patch).toBe(RiskLevel.HIGH);
    } finally {
      cleanup(dir);
    }
  });

  it("applies multi-hunk modifications, file creation, and file deletion atomically", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "src", "app.ts"),
        "line1\nline2\nline3\nline4\nline5\nline6\n",
      );
      fs.writeFileSync(path.join(dir, "src", "old.ts"), "obsolete 1\nobsolete 2\n");

      const patch = [
        "diff --git a/src/app.ts b/src/app.ts",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -1,3 +1,4 @@",
        " line1",
        "-line2",
        "+line2_updated",
        "+line2_extra",
        " line3",
        "@@ -5,2 +6,2 @@",
        " line5",
        "-line6",
        "+line6_updated",
        "diff --git a/src/new/created.ts b/src/new/created.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/src/new/created.ts",
        "@@ -0,0 +1,2 @@",
        "+export const created = true;",
        "+export const n = 1;",
        "diff --git a/src/old.ts b/src/old.ts",
        "deleted file mode 100644",
        "--- a/src/old.ts",
        "+++ /dev/null",
        "@@ -1,2 +0,0 @@",
        "-obsolete 1",
        "-obsolete 2",
        "",
      ].join("\n");

      const tool = createApplyPatchTool({ guard });
      const res = JSON.parse(await tool.execute({ patch }));
      expect(res.applied).toBe(true);
      expect(res.filesChanged).toBe(3);
      expect(res.files).toEqual([
        {
          path: "src/app.ts",
          action: "modified",
          hunksApplied: 2,
          linesAdded: 3,
          linesRemoved: 2,
        },
        {
          path: "src/new/created.ts",
          action: "created",
          hunksApplied: 1,
          linesAdded: 2,
          linesRemoved: 0,
        },
        {
          path: "src/old.ts",
          action: "deleted",
          hunksApplied: 1,
          linesAdded: 0,
          linesRemoved: 2,
        },
      ]);

      expect(fs.readFileSync(path.join(dir, "src", "app.ts"), "utf-8")).toBe(
        "line1\nline2_updated\nline2_extra\nline3\nline4\nline5\nline6_updated\n",
      );
      expect(fs.readFileSync(path.join(dir, "src", "new", "created.ts"), "utf-8")).toBe(
        "export const created = true;\nexport const n = 1;\n",
      );
      expect(fs.existsSync(path.join(dir, "src", "old.ts"))).toBe(false);
    } finally {
      cleanup(dir);
    }
  });

  it("leaves zero files modified when a later file's hunk fails validation", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "first.txt"), "hello\nworld\n");
      fs.writeFileSync(path.join(dir, "second.txt"), "alpha\nbeta\n");

      const badPatch = [
        "--- a/first.txt",
        "+++ b/first.txt",
        "@@ -1,2 +1,2 @@",
        " hello",
        "-world",
        "+CHANGED",
        "--- a/second.txt",
        "+++ b/second.txt",
        "@@ -1,2 +1,2 @@",
        " alpha",
        "-DOES_NOT_MATCH",
        "+gamma",
      ].join("\n");

      const tool = createApplyPatchTool({ guard });
      const res = await tool.execute({ patch: badPatch });
      expect(res).toContain("Error:");
      expect(res).toContain("no files modified");
      // First file MUST remain completely untouched!
      expect(fs.readFileSync(path.join(dir, "first.txt"), "utf-8")).toBe("hello\nworld\n");
      expect(fs.readFileSync(path.join(dir, "second.txt"), "utf-8")).toBe("alpha\nbeta\n");
    } finally {
      cleanup(dir);
    }
  });

  it("blocks workspace escapes across any file in the patch before touching disk", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "safe.txt"), "keep\n");

      const escapePatch = [
        "--- a/safe.txt",
        "+++ b/safe.txt",
        "@@ -1 +1 @@",
        "-keep",
        "+modified",
        "--- /dev/null",
        "+++ b/../escaped.txt",
        "@@ -0,0 +1 @@",
        "+evil",
      ].join("\n");

      const tool = createApplyPatchTool({ guard });
      const res = await tool.execute({ patch: escapePatch });
      expect(res).toContain("Workspace escape blocked");
      expect(fs.readFileSync(path.join(dir, "safe.txt"), "utf-8")).toBe("keep\n");
      expect(fs.existsSync(path.resolve(dir, "../escaped.txt"))).toBe(false);
    } finally {
      cleanup(dir);
    }
  });

  it("handles lines beginning with '--'/'++' and no-trailing-newline markers cleanly", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "doc.md"), "# Title\n-- old rule\nend");

      const patch = [
        "--- a/doc.md",
        "+++ b/doc.md",
        "@@ -1,3 +1,3 @@",
        " # Title",
        "--- old rule",
        "+++ new rule",
        "-end",
        "\\ No newline at end of file",
        "+done",
        "\\ No newline at end of file",
      ].join("\n");

      const tool = createApplyPatchTool({ guard });
      const res = JSON.parse(await tool.execute({ patch }));
      expect(res.applied).toBe(true);
      expect(fs.readFileSync(path.join(dir, "doc.md"), "utf-8")).toBe(
        "# Title\n++ new rule\ndone",
      );
    } finally {
      cleanup(dir);
    }
  });

  it("rejects creating over existing files and malformed patches cleanly", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "exists.txt"), "original\n");
      const tool = createApplyPatchTool({ guard });

      expect(await tool.execute({ patch: "" })).toContain("patch is required");
      expect(await tool.execute({ patch: "not a diff at all" })).toContain("invalid patch");

      const dupCreate = [
        "--- /dev/null",
        "+++ b/exists.txt",
        "@@ -0,0 +1 @@",
        "+overwrite",
      ].join("\n");
      expect(await tool.execute({ patch: dupCreate })).toContain("already exists");
      expect(fs.readFileSync(path.join(dir, "exists.txt"), "utf-8")).toBe("original\n");
    } finally {
      cleanup(dir);
    }
  });

  it("parses and applies CRLF-encoded unified diffs cleanly to both LF and CRLF files", async () => {
    const { dir, guard } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "unix.txt"), "first\n\nold\nlast\n");
      fs.writeFileSync(path.join(dir, "win.txt"), "one\r\ntwo\r\nthree\r\n");

      const crlfPatch = [
        "--- a/unix.txt",
        "+++ b/unix.txt",
        "@@ -1,4 +1,4 @@",
        " first",
        "",
        "-old",
        "+new",
        " last",
        "--- a/win.txt",
        "+++ b/win.txt",
        "@@ -1,3 +1,3 @@",
        " one",
        "-two",
        "+TWO",
        " three",
        "",
      ].join("\r\n");

      const tool = createApplyPatchTool({ guard });
      const res = JSON.parse(await tool.execute({ patch: crlfPatch }));
      expect(res.applied).toBe(true);
      expect(res.filesChanged).toBe(2);
      expect(fs.readFileSync(path.join(dir, "unix.txt"), "utf-8")).toBe(
        "first\n\nnew\nlast\n",
      );
      expect(fs.readFileSync(path.join(dir, "win.txt"), "utf-8")).toBe(
        "one\r\nTWO\r\nthree\r\n",
      );
    } finally {
      cleanup(dir);
    }
  });
});
