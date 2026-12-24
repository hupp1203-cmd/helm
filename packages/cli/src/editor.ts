// packages/cli/src/editor.ts
import { spawnSync } from "node:child_process";
import { writeFileSync, readFileSync, unlinkSync, mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Interface as ReadlineInterface } from "node:readline";
import type { InputFrame } from "./input-frame.js";

interface EditorDeps {
  rl: ReadlineInterface & {
    line: string;
    cursor: number;
    _refreshLine: () => void;
  };
  frame: InputFrame;
  onStatusPause: () => void;
  onStatusResume: () => void;
}

function parseEditorCommand(raw: string): { bin: string; args: string[] } {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return { bin: tokens[0] ?? "vi", args: tokens.slice(1) };
}

export function openExternalEditor(deps: EditorDeps): boolean {
  const rawEditor =
    process.env.VISUAL ?? process.env.EDITOR ?? (process.platform === "win32" ? "notepad" : "vi");
  const { bin: editorBin, args: editorArgs } = parseEditorCommand(rawEditor);

  // 1. Pause TUI
  deps.frame.close();
  deps.onStatusPause();
  deps.rl.pause();

  const tmpDir = mkdtempSync(join(tmpdir(), "helm-edit-"));
  const tmpFile = join(tmpDir, "input.md");
  const isTTY = Boolean(process.stdin.isTTY);
  let content: string | null = null;
  let ok = false;

  try {
    // 2. Write current buffer to tmp file
    writeFileSync(tmpFile, deps.rl.line, "utf-8");

    // 3. Restore cooked mode so the editor gets a proper terminal
    if (isTTY) {
      try { process.stdin.setRawMode(false); } catch { /* ignore */ }
    }

    // 4. Run the editor synchronously (inherits stdio)
    const res = spawnSync(editorBin, [...editorArgs, tmpFile], { stdio: "inherit" });
    ok = !res.error && res.status === 0;

    // 5. Read back edited content on success
    if (ok) {
      try {
        content = readFileSync(tmpFile, "utf-8");
      } catch { /* ignore */ }
    }
  } finally {
    // Clean up temp file/dir
    try { unlinkSync(tmpFile); } catch { /* ignore */ }
    try { rmdirSync(tmpDir); } catch { /* ignore */ }

    // Re-enable raw mode before resuming readline
    if (isTTY) {
      try { process.stdin.setRawMode(true); } catch { /* ignore */ }
    }

    // Resume TUI and reopen InputFrame properly (repaint() is a no-op after close())
    deps.rl.resume();
    deps.onStatusResume();
    deps.frame.open(() => deps.rl.prompt());
    if (content !== null) {
      deps.rl.line = content.replace(/\r?\n$/, "");
      deps.rl.cursor = deps.rl.line.length;
    }
    deps.rl._refreshLine();
  }

  return ok;
}
