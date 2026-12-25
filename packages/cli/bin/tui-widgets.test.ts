import { describe, it, expect, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceGuard } from "@helm/runtime";
import {
  InputFrame,
  displayWidth,
  measureInputLayout,
  stripAnsi,
  type InputFrameLineInfo,
} from "../src/input-frame.js";
import {
  argsPreview,
  formatToolSummary,
  renderMd,
  renderToolCard,
} from "../src/transcript.js";
import { modelAbbr, renderStatusBar } from "../src/status-bar.js";
import { SessionStore } from "../src/session-store.js";
import { expandFileMentions } from "../src/mentions.js";
import { sanitize } from "../src/sanitize.js";
import { computeUnifiedDiff, renderUnifiedDiff } from "../src/diff.js";
import { expandPastes, PasteBuffer } from "../src/paste.js";
import { loadKeybindings, matchesBinding } from "../src/keybindings.js";
import { parseEditorCommand } from "../src/editor.js";
import { buildTheme, detectColorLevel } from "../src/theme.js";
import { TurnStateMachine } from "../src/state-machine.js";
import { scaffoldWorkspace } from "../src/init.js";

// ── Virtual Terminal Simulator for pixel-exact InputFrame verification ──────

class VirtualTerminal extends EventEmitter {
  readonly isTTY = true;
  columns: number;
  rows: number;
  grid: string[][];
  row = 0;
  col = 0;
  savedRow = 0;
  savedCol = 0;
  rawWrites: string[] = [];

  constructor(columns = 40, rows = 12) {
    super();
    this.columns = columns;
    this.rows = rows;
    this.grid = Array.from({ length: rows }, () => Array(columns).fill(" "));
  }

  private scrollUp(): void {
    this.grid.shift();
    this.grid.push(Array(this.columns).fill(" "));
  }

  private newline(): void {
    this.col = 0;
    if (this.row + 1 >= this.rows) {
      this.scrollUp();
    } else {
      this.row += 1;
    }
  }

  private clearRow(r: number, fromCol = 0): void {
    if (r < 0 || r >= this.rows) return;
    for (let c = fromCol; c < this.columns; c++) {
      this.grid[r]![c] = " ";
    }
  }

  write(chunk: string): boolean {
    this.rawWrites.push(chunk);
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    let i = 0;
    while (i < chunk.length) {
      const ch = chunk[i]!;
      if (ch === "\x1b") {
        // DECSC / DECRC
        if (chunk[i + 1] === "7") {
          this.savedRow = this.row;
          this.savedCol = this.col;
          i += 2;
          continue;
        }
        if (chunk[i + 1] === "8") {
          this.row = this.savedRow;
          this.col = this.savedCol;
          i += 2;
          continue;
        }
        // CSI
        if (chunk[i + 1] === "[") {
          const m = chunk.slice(i).match(/^\x1b\[([0-9;?]*)([A-Za-z])/);
          if (m) {
            const param = m[1]!;
            const cmd = m[2]!;
            const n = param ? Number.parseInt(param, 10) : 1;
            switch (cmd) {
              case "A":
                this.row = Math.max(0, this.row - (Number.isFinite(n) ? n : 1));
                break;
              case "B":
                this.row = Math.min(this.rows - 1, this.row + (Number.isFinite(n) ? n : 1));
                break;
              case "C":
                this.col = Math.min(this.columns - 1, this.col + (Number.isFinite(n) ? n : 1));
                break;
              case "D":
                this.col = Math.max(0, this.col - (Number.isFinite(n) ? n : 1));
                break;
              case "J": {
                const mode = param === "" ? 0 : n;
                if (mode === 0) {
                  this.clearRow(this.row, this.col);
                  for (let r = this.row + 1; r < this.rows; r++) this.clearRow(r, 0);
                } else if (mode === 2) {
                  for (let r = 0; r < this.rows; r++) this.clearRow(r, 0);
                }
                break;
              }
              case "K": {
                const mode = param === "" ? 0 : n;
                if (mode === 0) this.clearRow(this.row, this.col);
                else if (mode === 2) this.clearRow(this.row, 0);
                break;
              }
              case "m":
                // SGR color — ignored in plain cell grid
                break;
            }
            i += m[0].length;
            continue;
          }
        }
        i += 1;
        continue;
      }
      if (ch === "\r") {
        this.col = 0;
        i += 1;
        continue;
      }
      if (ch === "\n") {
        this.newline();
        i += 1;
        continue;
      }
      // Consume plain text chunk up to next control/ESC
      let end = i + 1;
      while (end < chunk.length && chunk[end] !== "\x1b" && chunk[end] !== "\r" && chunk[end] !== "\n") {
        end++;
      }
      for (const { segment } of seg.segment(chunk.slice(i, end))) {
        const w = displayWidth(segment);
        if (w === 0) continue;
        if (this.col + w > this.columns) {
          this.newline();
        }
        this.grid[this.row]![this.col] = segment;
        if (w === 2 && this.col + 1 < this.columns) {
          this.grid[this.row]![this.col + 1] = "";
        }
        this.col += w;
        if (this.col >= this.columns) {
          this.newline();
        }
      }
      i = end;
    }
    return true;
  }

  lineAt(r: number): string {
    return (this.grid[r] ?? []).join("").trimEnd();
  }

  allLines(): string[] {
    return this.grid.map((_, r) => this.lineAt(r));
  }
}

// ── 1. displayWidth, stripAnsi, measureInputLayout & InputFrame ─────────────

describe("displayWidth & stripAnsi", () => {
  it("strips ANSI SGR, CSI, and OSC 8 hyperlinks", () => {
    expect(stripAnsi("\x1b[1m\x1b[38;2;249;115;22m› \x1b[0m")).toBe("› ");
    expect(stripAnsi("\x1b]8;;https://example.com\x07link\x1b]8;;\x07")).toBe("link");
    expect(displayWidth("\x1b[1m\x1b[38;2;249;115;22m› \x1b[0m")).toBe(2);
  });

  it("measures ASCII, CJK, fullwidth, emoji, ZWJ, flags, and combining marks accurately", () => {
    expect(displayWidth("")).toBe(0);
    expect(displayWidth("hello")).toBe(5);
    expect(displayWidth("你好世界")).toBe(8);
    expect(displayWidth("hello 世界")).toBe(10);
    expect(displayWidth("한글テスト")).toBe(10);
    expect(displayWidth("ＡＢ")).toBe(4);
    expect(displayWidth("🚀")).toBe(2);
    expect(displayWidth("👨‍👩‍👧‍👦")).toBe(2);
    expect(displayWidth("🇺🇸")).toBe(2);
    expect(displayWidth("1️⃣")).toBe(2);
    expect(displayWidth("e\u0301")).toBe(1);
    expect(displayWidth("\u0301")).toBe(0);
    expect(displayWidth("⚠️")).toBe(2);
    expect(displayWidth("⚠")).toBe(1);
    expect(displayWidth("───")).toBe(3);
  });
});

describe("measureInputLayout", () => {
  it("computes wrapped layout for long ASCII and exact-margin boundary", () => {
    // 2 + 8 = 10 on 10-col terminal -> wraps cursor onto row 1, col 0 (matches Node readline)
    expect(measureInputLayout({ promptWidth: 2, line: "12345678", cursor: 8 }, 10)).toEqual({
      cursorRow: 1,
      cursorCol: 0,
      endRow: 1,
      endCol: 0,
    });
    // 2 + 12 = 14 -> row 1, col 4; cursor back at index 7 -> row 0, col 9
    expect(measureInputLayout({ promptWidth: 2, line: "123456789012", cursor: 7 }, 10)).toEqual({
      cursorRow: 0,
      cursorCol: 9,
      endRow: 1,
      endCol: 4,
    });
  });

  it("wraps wide CJK/emoji cleanly when a 2-col glyph hits the last column", () => {
    // cols=10, promptWidth=2, "1234567" reaches col 9; "中" (width 2) cannot fit at col 9 -> wraps to row 1 col 0..1 -> endCol=2
    expect(measureInputLayout({ promptWidth: 2, line: "1234567中", cursor: 8 }, 10)).toEqual({
      cursorRow: 1,
      cursorCol: 2,
      endRow: 1,
      endCol: 2,
    });
    // 6 CJK chars = 12 cols + prompt 2 = 14 cols -> row 1 col 4
    expect(measureInputLayout({ promptWidth: 2, line: "你好世界测试", cursor: 6 }, 10)).toEqual({
      cursorRow: 1,
      cursorCol: 4,
      endRow: 1,
      endCol: 4,
    });
  });
});

describe("InputFrame (virtual terminal verification)", () => {
  const noColor = buildTheme("no-color");

  it("paints top/bottom rules and repaints cleanly across multi-row wrapping, cursor movement, shrink, and close", () => {
    const term = new VirtualTerminal(10, 10);
    const fakeInput = new EventEmitter();
    const state: InputFrameLineInfo = { promptWidth: 2, line: "", cursor: 0 };
    const frame = new InputFrame(noColor, {
      lineSource: () => state,
      output: term,
      input: fakeInput,
    });
    frame.attach();

    // Open frame on empty line
    frame.open(() => term.write("› "));
    expect(term.lineAt(0)).toBe("─────────");
    expect(term.lineAt(1)).toBe("›");
    expect(term.lineAt(2)).toBe("─────────");
    expect([term.row, term.col]).toEqual([1, 2]);
    expect(frame.bottomRow).toBe(1);

    // Simulate typing 12 chars that wrap onto row 2 (spilling onto the old bottom border row!)
    state.line = "123456789012";
    state.cursor = state.line.length;
    term.write("123456789012");
    // Before repaint, old `───` still sits after "9012" on row 2
    expect(term.lineAt(2)).toContain("9012─");

    // Repaint must erase the trailing `───` on row 2 and move the bottom border to row 3
    frame.repaint();
    expect(term.lineAt(0)).toBe("─────────");
    expect(term.lineAt(1)).toBe("› 12345678");
    expect(term.lineAt(2)).toBe("9012");
    expect(term.lineAt(3)).toBe("─────────");
    expect([term.row, term.col]).toEqual([2, 4]);
    expect(frame.bottomRow).toBe(2);
    expect(frame.inputRowCount).toBe(2);

    // Move cursor back up onto row 1 (col 5) while prompt is still 2 rows -> repaint must NOT overwrite row 2!
    state.cursor = 3;
    term.row = 1;
    term.col = 5;
    frame.repaint();
    expect(term.lineAt(1)).toBe("› 12345678");
    expect(term.lineAt(2)).toBe("9012");
    expect(term.lineAt(3)).toBe("─────────");
    expect([term.row, term.col]).toEqual([1, 5]);

    // Shrink back to 1 row -> repaint must erase orphaned bottom border on row 3!
    state.line = "hi";
    state.cursor = 2;
    term.row = 1;
    term.col = 0;
    term.write("\x1b[2K› hi");
    term.row = 2;
    term.col = 0;
    term.write("\x1b[2K");
    term.row = 1;
    term.col = 4;
    frame.repaint();
    expect(term.lineAt(1)).toBe("› hi");
    expect(term.lineAt(2)).toBe("─────────");
    expect(term.lineAt(3)).toBe("");
    expect([term.row, term.col]).toEqual([1, 4]);

    // Pre-Enter close() erases bottom border cleanly and keeps cursor at end of input
    frame.close();
    expect(frame.isActive).toBe(false);
    expect(frame.bottomRow).toBeNull();
    expect(term.lineAt(1)).toBe("› hi");
    expect(term.lineAt(2)).toBe("");
    expect([term.row, term.col]).toEqual([1, 4]);

    frame.detach();
  });

  it("handles post-Enter close({ afterNewline: true }) after readline writes \\r\\n and clears rl.line", () => {
    const term = new VirtualTerminal(10, 10);
    const state: InputFrameLineInfo = { promptWidth: 2, line: "", cursor: 0 };
    const frame = new InputFrame(noColor, { lineSource: () => state, output: term });

    frame.open(() => term.write("› "));
    state.line = "abcdefghijklmno"; // 2 + 15 = 17 -> rows 1 & 2
    state.cursor = state.line.length;
    term.write(state.line);
    frame.repaint();

    expect(term.lineAt(1)).toBe("› abcdefgh");
    expect(term.lineAt(2)).toBe("ijklmno");
    expect(term.lineAt(3)).toBe("─────────");

    // Simulate Node readline on Enter: emits \r\n (landing on row 3 col 0) and resets rl.line = ""
    term.write("\r\n");
    state.line = "";
    state.cursor = 0;
    expect([term.row, term.col]).toEqual([3, 0]);

    frame.close({ afterNewline: true });
    expect(term.lineAt(1)).toBe("› abcdefgh");
    expect(term.lineAt(2)).toBe("ijklmno");
    expect(term.lineAt(3)).toBe("");
    expect([term.row, term.col]).toEqual([3, 0]);
    expect(frame.inputRowCount).toBe(2);
  });

  it("scrolls safely when wrapped input reaches the bottom row of the viewport", () => {
    // Tiny 4-row viewport so wrapping forces scroll!
    const term = new VirtualTerminal(10, 4);
    const state: InputFrameLineInfo = { promptWidth: 2, line: "", cursor: 0 };
    const frame = new InputFrame(noColor, { lineSource: () => state, output: term });

    // Start near bottom (row 1)
    term.row = 1;
    frame.open(() => term.write("› "));
    // Row 1: top rule, Row 2: "› ", Row 3: bottom rule
    expect(term.lineAt(1)).toBe("─────────");
    expect(term.lineAt(2)).toBe("›");
    expect(term.lineAt(3)).toBe("─────────");

    // Type wrapped line spilling onto row 3 (very bottom of screen!)
    state.line = "1234567890";
    state.cursor = 10;
    term.write("1234567890");
    frame.repaint();

    // Viewport scrolled up by 1:
    // Row 0: top rule, Row 1: "› 12345678", Row 2: "90", Row 3: bottom rule
    expect(term.lineAt(0)).toBe("─────────");
    expect(term.lineAt(1)).toBe("› 12345678");
    expect(term.lineAt(2)).toBe("90");
    expect(term.lineAt(3)).toBe("─────────");
    expect([term.row, term.col]).toEqual([2, 2]);
  });

  it("handles CJK wrapped input and pre-Enter close() without leaving ─ glued to text", () => {
    const term = new VirtualTerminal(10, 8);
    const state: InputFrameLineInfo = { promptWidth: 2, line: "", cursor: 0 };
    const frame = new InputFrame(noColor, { lineSource: () => state, output: term });

    frame.open(() => term.write("› "));
    state.line = "你好世界测试"; // 2 + 12 = 14 cols -> row 1 + row 2
    state.cursor = state.line.length;
    term.write(state.line);
    frame.repaint();

    expect(term.lineAt(1)).toBe("› 你好世界");
    expect(term.lineAt(2)).toBe("测试");
    expect(term.lineAt(3)).toBe("─────────");

    frame.close();
    expect(term.lineAt(1)).toBe("› 你好世界");
    expect(term.lineAt(2)).toBe("测试");
    expect(term.lineAt(3)).toBe("");
    expect([term.row, term.col]).toEqual([2, 4]);
  });

  it("remains backward-compatible with zero-arg constructor and no setLineSource", () => {
    const term = new VirtualTerminal(20, 6);
    const frame = new InputFrame(noColor, { output: term });
    frame.open(() => term.write("› "));
    expect(term.lineAt(0)).toBe("─".repeat(19));
    expect(term.lineAt(2)).toBe("─".repeat(19));
    frame.close();
    expect(term.lineAt(2)).toBe("");
    // Second close is idempotent
    frame.close();
    expect(frame.isActive).toBe(false);
  });
});

// ── 2. transcript.ts (argsPreview, formatToolSummary, renderMd) ─────────────

describe("transcript: argsPreview & renderToolCard", () => {
  const noColor = buildTheme("no-color");

  it("formats todos and edits arrays cleanly (never [object Object])", () => {
    const todos = Array.from({ length: 7 }, (_, i) => ({
      id: `t${i}`,
      content: `Task ${i}`,
      status: "pending",
    }));
    expect(argsPreview({ todos })).toBe("(7 todos)");
    expect(argsPreview({ todos: [todos[0]] })).toBe("(1 todo)");

    const card = renderToolCard(
      { name: "todo_write", args: { todos }, success: true, durationMs: 12, summary: "0/7 completed, 7 pending" },
      noColor,
    );
    expect(card).toContain("todo_write(7 todos)");
    expect(card).not.toContain("[object Object]");

    expect(
      argsPreview({
        filePath: "src/app.ts",
        edits: [
          { oldString: "a", newString: "b" },
          { oldString: "c", newString: "d" },
          { oldString: "e", newString: "f" },
        ],
      }),
    ).toBe("(src/app.ts, 3 edits)");

    expect(
      argsPreview({
        edits: [{ filePath: "src/x.ts", oldString: "a", newString: "b" }, { filePath: "src/y.ts" }],
      }),
    ).toBe("(src/x.ts, 2 edits)");

    expect(argsPreview({ edits: [{ a: 1 }, { a: 2 }, { a: 3 }] })).toBe("(3 edits)");
  });

  it("formats generic arrays, plain objects, circular objects, and priority keys cleanly", () => {
    expect(argsPreview({ items: ["a", "b"] })).toBe('(["a","b"])');
    expect(argsPreview({ items: [{ a: 1 }, { a: 2 }, { a: 3 }] })).toBe("([3 items])");
    expect(argsPreview({ items: [] })).toBe("([])");
    expect(argsPreview({ config: { retries: 3, dryRun: true } })).toBe('({"retries":3,"dryRun":true})');

    const circ: Record<string, unknown> = {};
    circ.self = circ;
    expect(argsPreview({ payload: circ })).toBe("({...})");

    expect(argsPreview({ file_path: "README.md", content: "long" })).toBe("(README.md)");
    expect(argsPreview({ filePath: undefined, command: "ls -la" })).toBe("(ls -la)");
    expect(argsPreview({ url: "https://example.com", timeoutMs: 5000 })).toBe("(https://example.com)");
    expect(argsPreview({ task: "audit tests", maxDepth: 2 })).toBe("(audit tests)");
    expect(argsPreview({ dir: "packages/cli" })).toBe("(packages/cli)");
    // pattern beats dirPath for grep/glob
    expect(argsPreview({ dirPath: "src", pattern: "TODO" })).toBe("(TODO)");
  });
});

describe("transcript: formatToolSummary", () => {
  it("summarizes bash exit codes with stdout/stderr/killed/timedOut", () => {
    expect(
      formatToolSummary("bash", JSON.stringify({ exitCode: 0, stdout: "\n  All 42 tests passed\nsecond line", stderr: "" })),
    ).toBe("exit 0: All 42 tests passed");
    expect(
      formatToolSummary("bash", JSON.stringify({ exitCode: 1, stdout: "info", stderr: "TypeError: boom\nstack" })),
    ).toBe("exit 1: TypeError: boom");
    expect(
      formatToolSummary("bash", JSON.stringify({ exitCode: 0, stdout: "", stderr: "" })),
    ).toBe("exit 0");
    expect(
      formatToolSummary("bash", JSON.stringify({ exitCode: -1, stdout: "", stderr: "", killed: true })),
    ).toBe("exit -1 (killed)");
  });

  it("summarizes git_status, git_diff, and git_log", () => {
    expect(
      formatToolSummary(
        "git_status",
        JSON.stringify({
          branch: "main",
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: ["a.ts", "b.ts"],
          untracked: ["c.ts"],
          clean: false,
        }),
      ),
    ).toBe("branch=main, 2 modified, 1 untracked");

    expect(
      formatToolSummary(
        "git_status",
        JSON.stringify({ branch: "feat/tui", ahead: 2, behind: 0, staged: [], unstaged: [], untracked: [], clean: true }),
      ),
    ).toBe("branch=feat/tui, clean, ahead 2");

    expect(
      formatToolSummary(
        "git_log",
        JSON.stringify({
          commits: Array.from({ length: 10 }, (_, i) => ({
            hash: `abcdef${i}123456`,
            shortHash: `abcdef${i}`,
            subject: i === 0 ? "fix: input frame wrapping" : `commit ${i}`,
          })),
        }),
      ),
    ).toBe("10 commits, latest abcdef0 fix: input frame wrapping");

    expect(
      formatToolSummary("git_diff", JSON.stringify({ diff: "--- a/x\n+++ b/x\n-old\n+new1\n+new2\n", staged: false, truncated: false, filePath: "x.ts" })),
    ).toBe("x.ts: +2/-1 lines");
  });

  it("summarizes todo_write, todo_read, and file/search tools", () => {
    expect(
      formatToolSummary(
        "todo_write",
        JSON.stringify({
          todos: [],
          summary: { completed: 4, in_progress: 1, pending: 2, cancelled: 0, total: 7 },
        }),
      ),
    ).toBe("4/7 completed, 1 in progress");

    expect(
      formatToolSummary(
        "todo_read",
        JSON.stringify({
          todos: [
            { id: "1", content: "a", status: "completed" },
            { id: "2", content: "b", status: "pending" },
          ],
        }),
      ),
    ).toBe("1/2 completed, 1 pending");

    expect(formatToolSummary("read", JSON.stringify({ path: "src/a.ts", totalLines: 50, content: "a\nb\nc" }))).toBe(
      "src/a.ts (3/50 lines)",
    );
    expect(formatToolSummary("read", JSON.stringify({ path: "src/a.ts", totalLines: 2, content: "a\nb" }))).toBe(
      "src/a.ts (2 lines)",
    );
    expect(formatToolSummary("write", JSON.stringify({ path: "src/a.ts", bytesWritten: 512 }))).toBe(
      "src/a.ts (512 bytes)",
    );
    expect(formatToolSummary("edit", JSON.stringify({ path: "src/a.ts", replaced: true, matchCount: 1 }))).toBe(
      "src/a.ts (replaced)",
    );
    expect(formatToolSummary("edit", JSON.stringify({ path: "src/a.ts", replaced: true, matchCount: 3 }))).toBe(
      "src/a.ts (3 replacements)",
    );
    expect(
      formatToolSummary("multi_edit", JSON.stringify({ path: "src/a.ts", editsApplied: 3, totalReplacements: 5 })),
    ).toBe("src/a.ts (3 edits, 5 replacements)");
    expect(
      formatToolSummary("delete_file", JSON.stringify({ path: "old.ts", deleted: true, type: "file" })),
    ).toBe("deleted old.ts");
    expect(
      formatToolSummary(
        "ls",
        JSON.stringify({
          entries: [
            { name: "src", type: "directory", size: 0 },
            { name: "a.ts", type: "file", size: 10 },
            { name: "b.ts", type: "file", size: 20 },
          ],
        }),
      ),
    ).toBe("3 entries (1 dir, 2 files)");
    expect(
      formatToolSummary("glob", JSON.stringify({ matches: ["src/a.ts", "src/b.ts"], count: 2, pattern: "**/*.ts" })),
    ).toBe("2 files (src/a.ts, …)");
    expect(
      formatToolSummary(
        "grep",
        JSON.stringify({
          matches: [
            { file: "src/a.ts", line: 10, text: "foo" },
            { file: "src/a.ts", line: 20, text: "foo" },
            { file: "src/b.ts", line: 5, text: "foo" },
          ],
          count: 3,
          truncated: false,
        }),
      ),
    ).toBe("3 matches in 2 files");
    expect(formatToolSummary("bash", "Error: command blocked by safety")).toBe("Error: command blocked by safety");
  });
});

describe("transcript: renderMd edge cases", () => {
  const noColor = buildTheme("no-color");
  const color = buildTheme("truecolor");

  it("handles nested backticks in fenced blocks and inline code", () => {
    const md = "````md\n```ts\nconst x = 1;\n```\n````\nUse ``a `b` c`` and `` `tick` ``.";
    const out = renderMd(md, noColor);
    expect(out).toContain("  │ ```ts");
    expect(out).toContain("  │ const x = 1;");
    expect(out).toContain("  │ ```");
    expect(out).toContain("Use a `b` c and `tick`.");
  });

  it("handles bold+code combinations without breaking ANSI bold styling", () => {
    const md = "Please **run `npm test` now** and check **the `a ** b` operator**.";
    const plain = renderMd(md, noColor);
    expect(plain).toBe("Please run npm test now and check the a ** b operator.");

    const styled = renderMd("**run `npm test` now**", color);
    expect(styled).toBe(`${color.bold("run ")}${color.dim("npm test")}${color.bold(" now")}`);
  });

  it("renders GFM pipe tables cleanly and ignores ordinary pipe text", () => {
    const md = [
      "| Tool | Status |",
      "| --- | --- |",
      "| `bash` | **ok** |",
      "| grep | 3 matches |",
      "",
      "foo | bar is not a table",
    ].join("\n");
    const out = renderMd(md, noColor);
    expect(out).toContain("  Tool │ Status");
    expect(out).toContain("  ─────┼───────");
    expect(out).toContain("  bash │ ok");
    expect(out).toContain("  grep │ 3 matches");
    expect(out).toContain("foo | bar is not a table");
  });

  it("normalizes Windows CRLF line endings cleanly", () => {
    const md = "# Heading\r\n- item 1\r\n```js\r\nconsole.log(1);\r\n```\r\n";
    const out = renderMd(md, noColor);
    expect(out).not.toContain("\r");
    expect(out).toContain("Heading\n");
    expect(out).toContain("  • item 1");
    expect(out).toContain("  │ console.log(1);");
  });
});

// ── 3. status-bar.ts ────────────────────────────────────────────────────────

describe("status-bar enhancements", () => {
  const noColor = buildTheme("no-color");

  it("modelAbbr preserves meaningful names like hy4-flash and deepseek-v4-flash when space allows", () => {
    expect(modelAbbr("hy4-flash", 12)).toBe("hy4-flash");
    expect(modelAbbr("hy4-flash[1m]", 12)).toBe("hy4-flash");
    expect(modelAbbr("deepseek-v4-flash", 18)).toBe("deepseek-v4-flash");
    expect(modelAbbr("deepseek-v4-flash[200k]", 18)).toBe("deepseek-v4-flash");
    expect(modelAbbr("openrouter/deepseek-v4-flash", 18)).toBe("deepseek-v4-flash");
    expect(modelAbbr("claude-sonnet-4-20250514", 16)).toBe("claude-sonnet-4");
    expect(modelAbbr("deepseek-v4-flash", 12)).toBe("deepseek-v4…");
  });

  it("renders optional thinkingChars and budgetLabel at >=80 and >=100 cols", () => {
    const wide = renderStatusBar({
      theme: noColor,
      cols: 120,
      model: "deepseek-v4-flash",
      mode: "interactive",
      contextPct: 25,
      cost: 0.012,
      durationMs: 4000,
      currentTool: null,
      bgTasks: 0,
      thinkingChars: 2450,
      budgetLabel: "32k/128k",
    });
    expect(wide).toContain("deepseek-v4-flash");
    expect(wide).toContain("32k/128k");
    expect(wide).toContain("think 2.5k");

    const medium = renderStatusBar({
      theme: noColor,
      cols: 80,
      model: "deepseek-v4-flash",
      mode: "interactive",
      contextPct: 25,
      cost: null,
      durationMs: 4000,
      currentTool: null,
      bgTasks: 0,
      thinkingChars: 420,
      budgetLabel: "32k/128k",
    });
    expect(medium).toContain("deepseek-v4-flash");
    expect(medium).toContain("think 420");
    expect(medium).toContain("32k/128k");

    const narrow = renderStatusBar({
      theme: noColor,
      cols: 60,
      model: "hy4-flash",
      mode: "interactive",
      contextPct: 25,
      cost: null,
      durationMs: 4000,
      currentTool: null,
      bgTasks: 0,
    });
    expect(narrow).toContain("hy4-flash");
  });
});

// ── 4. session-store.ts resilience ──────────────────────────────────────────

describe("SessionStore resilience", () => {
  it("handles corrupt index entries, corrupt session files, latest() fallback, and atomic temp cleanup", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-sess-resilience-"));
    try {
      const store = new SessionStore(dir);
      store.save({
        id: "sess-good-1",
        title: "Good session",
        workspaceRoot: "/tmp/ws",
        provider: "deepseek",
        model: "deepseek-v4-flash",
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T01:00:00.000Z",
        turnCount: 1,
        costUsd: 0.001,
        messages: [
          { role: "user", content: "hi" },
          { role: "tool", toolCallId: "t1", content: "```ts\ncode\n```" },
        ],
      });
      store.save({
        id: "sess-corrupt-2",
        title: "Soon corrupt",
        workspaceRoot: "/tmp/ws",
        provider: "deepseek",
        model: "deepseek-v4-flash",
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T02:00:00.000Z",
        turnCount: 1,
        costUsd: 0.002,
        messages: [{ role: "user", content: "bye" }],
      });

      // No leftover .tmp.* files after rapid saves
      expect(readdirSync(dir).some((f) => f.includes(".tmp."))).toBe(false);

      // Corrupt the newest session JSON on disk
      writeFileSync(join(dir, "sess-corrupt-2.json"), "{broken json", "utf-8");
      expect(store.load("sess-corrupt-2")).toBeNull();

      // latest() skips corrupt newest entry and returns the valid older session!
      expect(store.latest("/tmp/ws")?.id).toBe("sess-good-1");

      // remove() still deletes a corrupt session + cleans index.json
      expect(store.remove("sess-corrupt-2")).toBe(true);
      expect(store.list().map((e) => e.id)).toEqual(["sess-good-1"]);

      // Inject malformed entries into index.json — list() must not throw
      writeFileSync(
        join(dir, "index.json"),
        JSON.stringify([null, { bad: true }, { id: "../escape" }, { id: "sess-good-1", workspaceRoot: "/tmp/ws" }]),
        "utf-8",
      );
      expect(store.list().map((e) => e.id)).toEqual(["sess-good-1"]);

      // Markdown export uses longer fence when tool output contains triple backticks
      const md = store.formatMarkdown(store.load("sess-good-1")!);
      expect(md).toContain("````");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── 5. mentions.ts edge cases ───────────────────────────────────────────────

describe("expandFileMentions edge cases", () => {
  it("handles trailing punctuation, parentheses, spaces (quoted and escaped), and out-of-range lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-mentions-edge-"));
    try {
      mkdirSync(join(dir, "my folder"), { recursive: true });
      writeFileSync(join(dir, "app.ts"), "line1\nline2\nline3\n", "utf-8");
      writeFileSync(join(dir, "my folder", "my notes.txt"), "alpha\nbeta\ngamma\n", "utf-8");
      writeFileSync(join(dir, "my folder", "other file.txt"), "one\ntwo\n", "utf-8");
      const guard = new WorkspaceGuard(dir);

      const res = expandFileMentions(
        'Check @app.ts. Also see (@app.ts:2-3!), @"my folder/my notes.txt":1-2, and @my\\ folder/other\\ file.txt?',
        guard,
      );

      expect(res.attachments.map((a) => ({ path: a.path, lines: a.lines }))).toEqual([
        { path: "app.ts", lines: 3 },
        { path: "app.ts", lines: 2 },
        { path: "my folder/my notes.txt", lines: 2 },
        { path: "my folder/other file.txt", lines: 2 },
      ]);
      expect(res.warnings).toEqual([]);

      const oob = expandFileMentions("See @app.ts:99-120", guard);
      expect(oob.attachments).toHaveLength(0);
      expect(oob.warnings.some((w) => w.includes("exceeds file length"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── 6. sanitize.ts hardening ────────────────────────────────────────────────

describe("sanitize OSC/CSI hardening", () => {
  it("strips 8-bit OSC/DCS, OSC 8 hyperlinks, private CSI-m, truncated CSI, charset ESC, and C0 controls while preserving valid SGR", () => {
    expect(sanitize("\x9d0;title\x9chello")).toBe("hello");
    expect(sanitize("\x90payload\x9cok")).toBe("ok");
    expect(sanitize("\x1b]8;;https://evil.test\x1b\\click\x1b]8;;\x1b\\")).toBe("click");
    expect(sanitize("\x1b[>4;2mhello\x1b[?4m")).toBe("hello");
    expect(sanitize("hello\x1b[31")).toBe("hello");
    expect(sanitize("\x1b(0box\x1b(B\x1b#8")).toBe("box");
    expect(sanitize("a\x07\x08\x0e\x0fb\tc\n")).toBe("ab\tc\n");
    // Valid SGR (standard + truecolor + colon RGB) preserved
    const valid = "\x1b[1;38;2;249;115;22mhi\x1b[38:2:0:255:0m!\x1b[0m";
    expect(sanitize(valid)).toBe(valid);
  });
});

// ── 7. diff, paste, keybindings, editor, theme, state-machine, init ─────────

describe("audited widget helpers", () => {
  afterEach(() => {
    // Restore env if mutated
  });

  it("diff.ts produces standard 0,0 hunk headers for empty files and handles CRLF", () => {
    const added = computeUnifiedDiff("", "a\nb\n", "new.ts");
    expect(added).toContain("@@ -0,0 +1,2 @@");
    const removed = computeUnifiedDiff("a\nb\n", "", "old.ts");
    expect(removed).toContain("@@ -1,2 +0,0 @@");
    const t = buildTheme("no-color");
    expect(renderUnifiedDiff("--- a/f\r\n+++ b/f\r\n+hi", t, 10)).not.toContain("\r");
  });

  it("paste.ts ignores empty placeholder keys and supports reset()", () => {
    const blocks = new Map([["", "BAD"], ["[Pasted #1: 2 lines]", "x\ny"]]);
    expect(expandPastes("hello [Pasted #1: 2 lines]", blocks)).toBe("hello x\ny");
    const buf = new PasteBuffer();
    buf.start();
    buf.pushInner("a");
    buf.reset();
    expect(buf.pasting).toBe(false);
    expect(buf.end("b")).toEqual({ block: "b", echoedRows: 0 });
  });

  it("keybindings.ts accepts openEditor overrides and enforces modifiers + sequence", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-kb-test-"));
    try {
      const cfg = join(dir, "keybindings.json");
      writeFileSync(
        cfg,
        JSON.stringify({
          openEditor: [{ ctrl: true, name: "g" }],
          tabComplete: [{ name: "tab", sequence: "\t" }],
        }),
        "utf-8",
      );
      const kb = loadKeybindings(cfg);
      expect(kb.get("openEditor")).toEqual([{ ctrl: true, name: "g" }]);
      expect(matchesBinding({ ctrl: true, name: "g" }, kb.get("openEditor")!)).toBe(true);
      expect(matchesBinding({ ctrl: false, name: "g" }, kb.get("openEditor")!)).toBe(false);
      // Shift+Tab should not match plain tab
      expect(matchesBinding({ name: "tab", shift: true, sequence: "\x1b[Z" }, kb.get("tabComplete")!)).toBe(false);
      expect(matchesBinding({ name: "tab", sequence: "\t" }, kb.get("tabComplete")!)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("editor.ts parseEditorCommand handles quotes, escaped spaces, and empty fallback", () => {
    expect(parseEditorCommand('code --wait -n')).toEqual({ bin: "code", args: ["--wait", "-n"] });
    expect(parseEditorCommand('"/Applications/My Editor/bin" --wait')).toEqual({
      bin: "/Applications/My Editor/bin",
      args: ["--wait"],
    });
    expect(parseEditorCommand("/usr/local/my\\ editor -w")).toEqual({
      bin: "/usr/local/my editor",
      args: ["-w"],
    });
    expect(parseEditorCommand("   ").bin.length).toBeGreaterThan(0);
  });

  it("theme.ts treats empty NO_COLOR as unset and TERM=dumb as no-color", () => {
    const origNoColor = process.env.NO_COLOR;
    const origForce = process.env.FORCE_COLOR;
    const origTerm = process.env.TERM;
    try {
      process.env.NO_COLOR = "";
      process.env.FORCE_COLOR = "2";
      expect(detectColorLevel()).toBe("ansi256");

      delete process.env.NO_COLOR;
      delete process.env.FORCE_COLOR;
      process.env.TERM = "dumb";
      expect(detectColorLevel()).toBe("no-color");
    } finally {
      if (origNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = origNoColor;
      if (origForce === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = origForce;
      if (origTerm === undefined) delete process.env.TERM;
      else process.env.TERM = origTerm;
    }
  });

  it("state-machine.ts supports waiting_approval -> failed and safe listener removal during emit", () => {
    const sm = new TurnStateMachine();
    const seen: string[] = [];
    const once = (s: string) => {
      seen.push(s);
      sm.off("change", once);
    };
    sm.on("change", once);
    sm.on("change", (s) => seen.push(`second:${s}`));
    sm.send("sending");
    sm.send("running");
    sm.send("waiting_approval");
    sm.send("failed");
    expect(sm.state).toBe("failed");
    expect(seen).toContain("sending");
    expect(seen).toContain("second:failed");
  });

  it("init.ts scaffolds modern settings.json defaults (maxTokens, tokenBudget, budgetMode)", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-init-widget-"));
    try {
      const res = scaffoldWorkspace(dir);
      expect(res.created).toHaveLength(2);
      const settings = JSON.parse(readFileSync(join(dir, ".helm", "settings.json"), "utf-8")) as Record<string, unknown>;
      expect(settings.provider).toBe("deepseek");
      expect(settings.maxTokens).toBe(16384);
      expect(settings.tokenBudget).toBe(128000);
      expect(settings.budgetMode).toBe("context-window");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
