import { readdirSync } from "node:fs";
import { posix, relative, resolve } from "node:path";
import type * as readline from "node:readline";
import { loadRootGitignore, type WorkspaceGuard } from "@helm/runtime";
import {
  PasteBuffer,
  pastePlaceholder,
  expandPastes,
  BRACKETED_PASTE_ON,
} from "./paste.js";
import { theme } from "./theme.js";
import { InputFrame, displayWidth } from "./input-frame.js";
import { loadKeybindings, matchesBinding } from "./keybindings.js";
import { openExternalEditor } from "./editor.js";
import type { TurnStateMachine } from "./state-machine.js";
import { hr, renderWelcomeBox, type StatusController } from "./repl-ui.js";
import type { MenuController } from "./repl-menu.js";
import type { PendingApproval } from "./repl-approval.js";

// ── Smart Tab completion helpers (pure & unit-testable) ────────────────────

export const SLASH_SUBCOMMANDS: Record<string, readonly string[]> = {
  "/theme": ["dark", "light", "high-contrast", "no-color"],
  "/mode": ["interactive", "auto-approve", "auto-deny", "risk-threshold"],
  "/plan": ["on", "off", "toggle"],
  "/bg": ["list", "output", "kill", "kill-all"],
  "/checkpoint": ["list", "restore", "git", "clean"],
  "/memory": ["list", "show", "add", "clear", "reload"],
  "/compact": ["truncate", "summarize"],
  "/hooks": ["list", "trust", "untrust"],
};

function longestCommonPrefix(items: readonly string[]): string {
  if (items.length === 0) return "";
  let prefix = items[0]!;
  for (let i = 1; i < items.length; i++) {
    const s = items[i]!;
    let j = 0;
    while (j < prefix.length && j < s.length && prefix[j] === s[j]) j++;
    prefix = prefix.slice(0, j);
    if (!prefix) break;
  }
  return prefix;
}

export interface TabCompletionResult {
  matches: string[];
  replacementLine?: string;
  replacementCursor?: number;
}

/**
 * Complete top-level `/command` or second-token slash subcommand (e.g. `/theme d` → `/theme dark`).
 */
export function completeSlashInput(
  line: string,
  commandNames: readonly string[],
): TabCompletionResult {
  if (!line.startsWith("/")) return { matches: [] };
  const spaceIdx = line.indexOf(" ");
  if (spaceIdx === -1) {
    const matches = commandNames.filter((c) => c.startsWith(line));
    if (matches.length === 1) {
      return {
        matches,
        replacementLine: matches[0]!,
        replacementCursor: matches[0]!.length,
      };
    }
    const lcp = longestCommonPrefix(matches);
    if (lcp.length > line.length) {
      return { matches, replacementLine: lcp, replacementCursor: lcp.length };
    }
    return { matches };
  }

  const cmd = line.slice(0, spaceIdx).toLowerCase();
  const subcommands = SLASH_SUBCOMMANDS[cmd];
  if (!subcommands) return { matches: [] };

  const afterCmd = line.slice(spaceIdx + 1);
  // Only complete the first subcommand token (stop once user adds a second space)
  if (afterCmd.includes(" ")) return { matches: [] };

  const matches = subcommands.filter((sub) => sub.startsWith(afterCmd));
  if (matches.length === 1) {
    const next = `${cmd} ${matches[0]!}`;
    return { matches, replacementLine: next, replacementCursor: next.length };
  }
  const lcp = longestCommonPrefix(matches);
  if (lcp.length > afterCmd.length) {
    const next = `${cmd} ${lcp}`;
    return { matches, replacementLine: next, replacementCursor: next.length };
  }
  return { matches };
}

const SKIP_DIRS = new Set([".git", "node_modules"]);

/**
 * Complete an `@path` file/directory mention at `cursor` within `workspaceRoot`,
 * validated by `WorkspaceGuard` and respecting root `.gitignore`.
 */
export function completeAtPath(
  line: string,
  cursor: number,
  workspaceRoot: string,
  workspaceGuard: WorkspaceGuard,
): TabCompletionResult {
  const before = line.slice(0, cursor);
  const after = line.slice(cursor);
  const tokenMatch = before.match(/(?:^|\s)@([^\s@]*)$/);
  if (!tokenMatch) return { matches: [] };

  const rawFragment = tokenMatch[1] ?? "";
  const tokenStart = before.length - rawFragment.length - 1; // index of '@'

  // Split into directory prefix and basename prefix (normalized to POSIX '/')
  const normalized = rawFragment.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  const dirPart = lastSlash === -1 ? "" : normalized.slice(0, lastSlash);
  const namePrefix = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);

  // Reject path traversal outside workspace
  let targetDir: string;
  try {
    targetDir = dirPart ? workspaceGuard.validate(dirPart) : resolve(workspaceRoot);
  } catch {
    return { matches: [] };
  }

  const gitignore = loadRootGitignore(workspaceRoot);
  let dirents;
  try {
    dirents = readdirSync(targetDir, { withFileTypes: true });
  } catch {
    return { matches: [] };
  }

  const candidates: string[] = [];
  for (const entry of dirents) {
    if (!entry.name.startsWith(namePrefix)) continue;
    const isDir = entry.isDirectory();
    if (isDir && SKIP_DIRS.has(entry.name)) continue;

    const fullPath = resolve(targetDir, entry.name);
    try {
      workspaceGuard.validate(fullPath);
    } catch {
      continue;
    }

    const rel = relative(workspaceRoot, fullPath).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..")) continue;
    if (gitignore && gitignore.isIgnored(rel, isDir)) continue;

    const displayPath = dirPart ? posix.join(dirPart, entry.name) : entry.name;
    candidates.push(isDir ? `${displayPath}/` : displayPath);
  }

  candidates.sort();
  if (candidates.length === 0) return { matches: [] };

  if (candidates.length === 1) {
    const completed = `@${candidates[0]!}`;
    const nextLine = line.slice(0, tokenStart) + completed + after;
    return {
      matches: candidates,
      replacementLine: nextLine,
      replacementCursor: tokenStart + completed.length,
    };
  }

  const lcp = longestCommonPrefix(candidates);
  if (lcp.length > rawFragment.length) {
    const completed = `@${lcp}`;
    const nextLine = line.slice(0, tokenStart) + completed + after;
    return {
      matches: candidates,
      replacementLine: nextLine,
      replacementCursor: tokenStart + completed.length,
    };
  }
  return { matches: candidates };
}

// ── Trailing `\` multi-line continuation buffer ────────────────────────────

/**
 * Buffers input lines ending with a single unescaped trailing backslash (`\`).
 * Returns `{ complete: false }` while accumulating, and `{ complete: true, text }`
 * once a terminating line arrives.
 */
export class MultilineContinuationBuffer {
  private lines: string[] = [];

  get active(): boolean {
    return this.lines.length > 0;
  }

  clear(): void {
    this.lines = [];
  }

  /**
   * Check whether a line ends with an odd number of trailing backslashes
   * (so `foo\` continues, while `foo\\` is an escaped literal backslash).
   */
  static hasContinuationBackslash(line: string): boolean {
    let count = 0;
    for (let i = line.length - 1; i >= 0 && line[i] === "\\"; i--) {
      count++;
    }
    return count % 2 === 1;
  }

  push(line: string): { complete: false } | { complete: true; text: string } {
    if (MultilineContinuationBuffer.hasContinuationBackslash(line)) {
      this.lines.push(line.slice(0, -1));
      return { complete: false };
    }
    if (this.lines.length === 0) {
      return { complete: true, text: line };
    }
    const text = [...this.lines, line].join("\n");
    this.lines = [];
    return { complete: true, text };
  }
}

// ── REPL input controller (keypress, paste, completion, SIGINT, welcome) ───

export interface ReplInputController {
  reprompt(): void;
  dismissWelcome(): void;
  getPipedChain(): Promise<void>;
  dispose(): void;
}

export function attachReplInput(opts: {
  isTTY: boolean;
  rl: readline.Interface;
  frame: InputFrame;
  menu: MenuController;
  status: StatusController;
  sm: TurnStateMachine;
  workspaceRoot: string;
  workspaceGuard: WorkspaceGuard;
  welcomeBoxOpts: { title: string; greeting: string; cwd: string; tips: string[] };
  isClosing: () => boolean;
  setClosing: (closing: boolean) => void;
  getPendingApproval: () => PendingApproval | null;
  getActiveTurnController: () => AbortController | null;
  onSubmitInput: (input: string) => Promise<void>;
}): ReplInputController {
  const {
    isTTY,
    rl,
    frame,
    menu,
    status,
    sm,
    workspaceRoot,
    workspaceGuard,
    welcomeBoxOpts,
    isClosing,
    setClosing,
    getPendingApproval,
    getActiveTurnController,
    onSubmitInput,
  } = opts;

  const keybindings = loadKeybindings();
  const primaryPrompt = theme.bold(theme.accent("› "));
  const continuationPrompt = theme.dim("… ");
  const multiline = new MultilineContinuationBuffer();

  frame.setLineSource(() => ({
    promptWidth: displayWidth(rl.getPrompt()),
    line: rl.line,
    cursor: rl.cursor,
  }));
  frame.attach();
  rl.setPrompt(primaryPrompt);

  const reprompt = (): void => {
    if (isClosing()) return;
    try {
      rl.setPrompt(multiline.active ? continuationPrompt : primaryPrompt);
      if (!multiline.active) {
        status.printStatusBar();
      }
      frame.open(() => rl.prompt());
    } catch {
      // readline may have been closed between guard and call
    }
  };

  // ── Ctrl+X Ctrl+E chord & bracketed paste state ────────────────────────
  let ctrlXPending = false;
  const paste = new PasteBuffer();
  let pastePrefix = "";
  let pasteSeq = 0;
  const pastedBlocks = new Map<string, string>();
  if (isTTY) process.stdout.write(BRACKETED_PASTE_ON);

  const openEditor = () => {
    const rlI = rl as unknown as readline.Interface & {
      line: string;
      cursor: number;
      _refreshLine: () => void;
    };
    openExternalEditor({
      rl: rlI,
      frame,
      onStatusPause: () => status.pause(),
      onStatusResume: () => {
        status.resume();
        status.startTimer();
        status.paintStatusBar();
      },
    });
  };

  const onKeypress = (
    _chunk: unknown,
    key?: { name?: string; ctrl?: boolean; shift?: boolean; sequence?: string },
  ) => {
    if (!key || getPendingApproval()) return;

    if (menu.state.active) {
      const rlI = rl as unknown as {
        line: string;
        cursor: number;
        historyIndex?: number;
        _refreshLine: () => void;
      };
      if (key.name === "up" || key.name === "down") {
        const delta = key.name === "up" ? -1 : 1;
        menu.state.selected =
          (menu.state.selected + delta + menu.state.entries.length) % menu.state.entries.length;
        setImmediate(() => {
          if (!menu.state.active) return;
          rlI.historyIndex = -1;
          rlI.line = "/";
          rlI.cursor = 1;
          menu.erase();
          rlI._refreshLine();
          menu.render();
        });
        return;
      }
      if (key.name === "return") return;
      if (key.name === "escape" || matchesBinding(key, keybindings.get("escape") ?? [])) {
        menu.deactivate();
        return;
      }
      menu.deactivate();
    }

    if (!key.ctrl && isTTY && !multiline.active) {
      const rlI = rl as unknown as { line: string };
      setImmediate(() => {
        if (rlI.line === "/" && !menu.state.active && !getPendingApproval() && !isClosing()) {
          menu.activate();
        }
      });
    }

    if (key.name === "paste-start") {
      pastePrefix = rl.line;
      paste.start();
      return;
    }
    if (key.name === "paste-end") {
      const { block: rawBlock, echoedRows } = paste.end(rl.line);
      if (echoedRows === 0) {
        pastePrefix = "";
        return;
      }
      const prefix = pastePrefix;
      pastePrefix = "";
      const block =
        prefix && rawBlock.startsWith(prefix) ? rawBlock.slice(prefix.length) : rawBlock;
      const placeholder = pastePlaceholder(block, ++pasteSeq);
      pastedBlocks.set(placeholder, block);
      const nextLine = prefix + placeholder;
      const rlI = rl as unknown as { line: string; cursor: number; _refreshLine: () => void };
      rlI.line = nextLine;
      rlI.cursor = nextLine.length;
      if (isTTY) {
        frame.close();
        process.stdout.write(`\r\x1b[${echoedRows + 2}A\x1b[0J`);
        frame.open(() => rl.prompt());
        rlI.line = nextLine;
        rlI.cursor = nextLine.length;
        rlI._refreshLine();
        frame.repaint();
      } else {
        rlI._refreshLine();
      }
      return;
    }

    const openEditorBindings = keybindings.get("openEditor") ?? [];
    if (openEditorBindings.length > 0 && matchesBinding(key, openEditorBindings)) {
      openEditor();
      return;
    }

    if (key.ctrl && key.name === "x") {
      ctrlXPending = true;
      return;
    }
    if (ctrlXPending) {
      ctrlXPending = false;
      if (key.ctrl && key.name === "e") {
        openEditor();
        return;
      }
    }

    // Smart Tab completion: @path mentions AND slash commands + subcommands
    if (matchesBinding(key, keybindings.get("tabComplete") ?? [])) {
      const rlI = rl as unknown as { line: string; cursor: number; _refreshLine: () => void };
      const printCandidates = (candidates: readonly string[]) => {
        const savedLine = rlI.line;
        const savedCursor = rlI.cursor;
        if (isTTY) {
          frame.close();
          process.stdout.write("\n");
          console.log(theme.dim(candidates.join("  ")));
          frame.open(() => rl.prompt());
          rlI.line = savedLine;
          rlI.cursor = savedCursor;
          rlI._refreshLine();
          frame.repaint();
        } else {
          status.emit(theme.dim(candidates.join("  ")));
        }
      };

      const cursor = typeof rlI.cursor === "number" ? rlI.cursor : rlI.line.length;
      const atRes = completeAtPath(rlI.line, cursor, workspaceRoot, workspaceGuard);
      if (atRes.matches.length > 0) {
        if (atRes.replacementLine !== undefined) {
          rlI.line = atRes.replacementLine;
          rlI.cursor = atRes.replacementCursor ?? atRes.replacementLine.length;
          rlI._refreshLine();
        }
        if (atRes.matches.length > 1) {
          printCandidates(atRes.matches.slice(0, 20));
        }
        return;
      }

      if (rlI.line.startsWith("/")) {
        const slashRes = completeSlashInput(rlI.line, menu.getCommandNames());
        if (slashRes.replacementLine !== undefined) {
          rlI.line = slashRes.replacementLine;
          rlI.cursor = slashRes.replacementCursor ?? slashRes.replacementLine.length;
          rlI._refreshLine();
        }
        if (slashRes.matches.length > 1) {
          printCandidates(slashRes.matches);
        }
      }
    }
  };
  process.stdin.on("keypress", onKeypress);

  // ── Ctrl-C handling ────────────────────────────────────────────────────
  let lastIdleSigintMs = 0;
  let lastSigintHandledMs = 0;
  const onSigint = () => {
    const now = Date.now();
    if (now - lastSigintHandledMs < 50) return;
    lastSigintHandledMs = now;

    if (menu.state.active) {
      menu.deactivate();
      const rlI = rl as unknown as { line: string; cursor: number; _refreshLine: () => void };
      rlI.line = "";
      rlI.cursor = 0;
      rlI._refreshLine();
      return;
    }
    const pending = getPendingApproval();
    if (pending) {
      console.log("\n" + theme.dim("Approval cancelled."));
      pending.resolve("n");
      const ctrl = getActiveTurnController();
      if (ctrl && !ctrl.signal.aborted) {
        if (sm.canSend("cancelling")) sm.send("cancelling");
        ctrl.abort();
      }
      return;
    }
    const activeTurnCtrl = getActiveTurnController();
    if (activeTurnCtrl) {
      if (!activeTurnCtrl.signal.aborted) {
        status.stopSpinner();
        console.log("\n" + theme.dim("Interrupted."));
        if (sm.canSend("cancelling")) sm.send("cancelling");
        activeTurnCtrl.abort();
      }
      return;
    }
    if (multiline.active) {
      multiline.clear();
      rl.write(null as unknown as string, { ctrl: true, name: "u" });
      frame.close();
      process.stdout.write("\n" + theme.dim("Multi-line input cancelled.") + "\n");
      reprompt();
      return;
    }
    if (rl.line.length > 0) {
      rl.write(null as unknown as string, { ctrl: true, name: "u" });
      lastIdleSigintMs = 0;
      return;
    }
    if (now - lastIdleSigintMs < 1500) {
      setClosing(true);
      frame.close();
      process.stdout.write((isTTY ? "\n\x1b[2K" : "\n") + theme.bold("Goodbye.") + "\n");
      rl.close();
    } else {
      lastIdleSigintMs = now;
      frame.close();
      process.stdout.write(
        (isTTY ? "\n\x1b[2K" : "\n") +
          theme.dim("Press Ctrl-C again to exit (or /exit).") +
          "\n",
      );
      reprompt();
    }
  };
  process.on("SIGINT", onSigint);
  rl.on("SIGINT", onSigint);

  // ── Welcome box ────────────────────────────────────────────────────────
  let welcomeLineCount = 0;
  let welcomeActive = true;

  const printWelcome = (): void => {
    const box = renderWelcomeBox(welcomeBoxOpts);
    welcomeLineCount = box.split("\n").length + 2;
    process.stdout.write("\n" + box + "\n\n");
  };

  const redrawWelcome = (): void => {
    if (!welcomeActive || !process.stdout.isTTY) return;
    frame.close();
    const eraseRows = welcomeLineCount + 3;
    process.stdout.write(`\r\x1b[${eraseRows}A\x1b[0J`);
    printWelcome();
    reprompt();
  };

  const dismissWelcome = (): void => {
    if (welcomeActive) {
      welcomeActive = false;
      process.stdout.removeListener("resize", redrawWelcome);
    }
  };

  printWelcome();
  reprompt();
  process.stdout.on("resize", redrawWelcome);

  // ── Readline line handler (with trailing `\` continuation) ─────────────
  const handleLine = (line: string): Promise<void> | null => {
    const pending = getPendingApproval();
    if (pending) {
      pending.resolve(line);
      return null;
    }
    if (isClosing()) return null;
    if (paste.pasting) {
      paste.pushInner(line);
      return null;
    }

    if (menu.state.active) {
      const selected = menu.state.entries[menu.state.selected];
      menu.deactivate(false, true);
      if (selected && line.trim() === "/") {
        frame.close({ afterNewline: true });
        return onSubmitInput(selected.name).catch((err) => {
          console.error(`REPL error: ${(err as Error).message}`);
          if (!isClosing()) {
            hr();
            reprompt();
          }
        });
      }
    }

    frame.close({ afterNewline: true });

    const expanded = pastedBlocks.size > 0 ? expandPastes(line, pastedBlocks) : line;
    pastedBlocks.clear();

    const mlRes = multiline.push(expanded);
    if (!mlRes.complete) {
      reprompt();
      return null;
    }
    rl.setPrompt(primaryPrompt);

    const submitted = mlRes.text;
    if (!submitted.trim()) {
      if (isClosing()) return null;
      if (isTTY) {
        const eraseRows = 2 + frame.inputRowCount;
        process.stdout.write(`\x1b[${eraseRows}A\x1b[0J`);
      }
      reprompt();
      return null;
    }

    if (isTTY) process.stdout.write("\n");
    return onSubmitInput(submitted).catch((err) => {
      console.error(`REPL error: ${(err as Error).message}`);
      if (!isClosing()) {
        hr();
        reprompt();
      }
    });
  };

  let pipedChain = Promise.resolve();
  rl.on("line", (line) => {
    if (isTTY || getPendingApproval() || paste.pasting) {
      void handleLine(line);
    } else {
      pipedChain = pipedChain.then(async () => {
        const p = handleLine(line);
        if (p) await p;
      });
    }
  });

  return {
    reprompt,
    dismissWelcome,
    getPipedChain: () => pipedChain,
    dispose: () => {
      process.stdin.off("keypress", onKeypress);
      process.stdout.off("resize", redrawWelcome);
      process.off("SIGINT", onSigint);
      rl.off("SIGINT", onSigint);
    },
  };
}
