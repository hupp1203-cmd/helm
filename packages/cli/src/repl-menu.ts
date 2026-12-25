import type * as readline from "node:readline";
import type { SkillRegistry } from "@helm/skill";
import type { InputFrame } from "./input-frame.js";
import { theme } from "./theme.js";
import { truncVis, visLen } from "./repl-ui.js";
import type { MenuEntry } from "./repl-types.js";

export const EXTRA_DIRECT_COMMANDS: MenuEntry[] = [
  { name: "/model", description: "Show or live-switch the active model (/model [name])" },
  { name: "/config", description: "Show active session configuration (redacts secrets)" },
  { name: "/max-tokens", description: "Show or live-update max output tokens (/max-tokens [n])" },
  { name: "/thinking", description: "Show or toggle live reasoning preview (/thinking [on|off])" },
  { name: "/plan", description: "Toggle read-only plan mode (/plan [on|off])" },
  { name: "/bg", description: "Manage background shell tasks (/bg [list|output <id>|kill <id>|kill-all])" },
  { name: "/retry", description: "Roll back and re-run the last user prompt" },
  { name: "/undo", description: "Undo the latest file edit checkpoint (code-only restore)" },
  { name: "/context", description: "Show token budget breakdown and usage bar" },
  { name: "/diff", description: "Show colorized git diff for workspace or a file (/diff [file])" },
  { name: "/tasks", description: "Show current session task checklist" },
  { name: "/sessions", description: "List saved sessions" },
  { name: "/resume", description: "Resume a saved session by ID or prefix (/resume <id>)" },
  { name: "/export", description: "Export current conversation (/export [path.{md,json}])" },
  { name: "/init", description: "Scaffold .helm/settings.json and memory template (/init [--force])" },
  { name: "/mode", description: "Switch permission mode (interactive|auto-approve|auto-deny|risk-threshold)" },
  { name: "/theme", description: "Switch UI theme (dark|light|high-contrast|no-color)" },
  { name: "/compact", description: "Compact conversation history ([truncate|summarize])" },
  { name: "/expand", description: "Show full text of last collapsed tool output" },
  { name: "/rewind", description: "List or restore checkpoints (/rewind <id> <1-6|action>)" },
  { name: "/checkpoint", description: "Manage checkpoints (list|restore|git|clean)" },
  { name: "/quit", description: "Alias for /exit" },
  { name: "/q", description: "Alias for /exit" },
];

export interface MenuState {
  active: boolean;
  entries: MenuEntry[];
  selected: number;
  lineCount: number;
}

export interface MenuController {
  readonly state: MenuState;
  buildMenuEntries(): MenuEntry[];
  getCommandNames(): string[];
  render(): void;
  erase(alreadyNewlined?: boolean): void;
  activate(): void;
  deactivate(restoreFrame?: boolean, alreadyNewlined?: boolean): void;
}

export function createMenuController(opts: {
  isTTY: boolean;
  rl: readline.Interface;
  frame: InputFrame;
  skillRegistry: SkillRegistry;
  isClosing: () => boolean;
}): MenuController {
  const { isTTY, rl, frame, skillRegistry, isClosing } = opts;
  const state: MenuState = {
    active: false,
    entries: [],
    selected: 0,
    lineCount: 0,
  };

  const buildMenuEntries = (): MenuEntry[] => {
    const entries: MenuEntry[] = [];
    for (const s of skillRegistry.list()) {
      entries.push({ name: `/${s.name}`, description: s.description });
    }
    for (const extra of EXTRA_DIRECT_COMMANDS) {
      if (!entries.some((e) => e.name === extra.name)) {
        entries.push(extra);
      }
    }
    return entries;
  };

  const getCommandNames = (): string[] => buildMenuEntries().map((e) => e.name);

  const render = (): void => {
    if (!isTTY) return;
    const entries = state.entries;
    if (entries.length === 0) return;
    const maxRows = Math.min(
      entries.length,
      Math.max(5, Math.min(10, (process.stdout.rows || 24) - 6)),
    );
    let start = 0;
    if (entries.length > maxRows) {
      start = Math.max(
        0,
        Math.min(entries.length - maxRows, state.selected - Math.floor(maxRows / 2)),
      );
    }
    const visible = entries.slice(start, start + maxRows);
    const maxNameLen = Math.max(...entries.map((e) => e.name.length));
    const cols = Math.min(80, Math.max(20, (process.stdout.columns || 80) - 1));
    const lines: string[] = [];
    for (let i = 0; i < visible.length; i++) {
      const entryIdx = start + i;
      const e = visible[i]!;
      const name = e.name.padEnd(maxNameLen);
      const line =
        entryIdx === state.selected
          ? theme.accent("▸ ") + theme.bold(name) + "  " + e.description
          : "  " + theme.dim(name) + "  " + theme.dim(e.description);
      lines.push(truncVis(line, cols));
    }
    if (entries.length > maxRows) {
      const counter = ` (${state.selected + 1}/${entries.length}) `;
      const dashes = Math.max(0, cols - counter.length);
      lines.push(theme.dim("─".repeat(dashes) + counter));
    } else {
      lines.push(theme.dim("─".repeat(cols)));
    }
    state.lineCount = lines.length;
    process.stdout.write("\n" + lines.map((l) => `\x1b[2K${l}`).join("\n"));
    const col = visLen(rl.getPrompt()) + visLen(rl.line);
    process.stdout.write(`\x1b[${lines.length}A\r` + (col > 0 ? `\x1b[${col}C` : ""));
  };

  const erase = (alreadyNewlined = false): void => {
    if (!isTTY || state.lineCount <= 0) {
      state.lineCount = 0;
      return;
    }
    if (alreadyNewlined) {
      process.stdout.write("\r\x1b[0J");
    } else {
      process.stdout.write("\r\x1b[1B\x1b[0J\x1b[1A");
    }
    state.lineCount = 0;
  };

  const activate = (): void => {
    if (!isTTY) return;
    frame.close();
    state.active = true;
    state.entries = buildMenuEntries();
    state.selected = 0;
    render();
  };

  const deactivate = (restoreFrame = true, alreadyNewlined = false): void => {
    state.active = false;
    erase(alreadyNewlined);
    const rlI = rl as unknown as { _refreshLine: () => void };
    if (restoreFrame && !isClosing()) {
      rlI._refreshLine();
      frame.resume();
    }
  };

  return {
    state,
    buildMenuEntries,
    getCommandNames,
    render,
    erase,
    activate,
    deactivate,
  };
}
