// packages/cli/src/keybindings.ts
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export type KeyAction =
  | "submit"
  | "interrupt"
  | "exit"
  | "newline"
  | "openEditor"
  | "tabComplete"
  | "historyPrev"
  | "historyNext"
  | "escape";

export interface KeyBinding {
  ctrl?: boolean;
  shift?: boolean;
  name: string;
  sequence?: string;
}

export type Keybindings = Map<KeyAction, KeyBinding[]>;

const DEFAULTS: Array<[KeyAction, KeyBinding[]]> = [
  ["submit",      [{ name: "return" }]],
  ["interrupt",   [{ ctrl: true, name: "c" }]],
  ["exit",        [{ ctrl: true, name: "d" }]],
  ["newline",     [{ ctrl: true, name: "j" }]],
  ["openEditor",  []],
  ["tabComplete", [{ name: "tab" }]],
  ["historyPrev", [{ name: "up" }]],
  ["historyNext", [{ name: "down" }]],
  ["escape",      [{ name: "escape" }]],
];

function isValidKeyBinding(v: unknown): v is KeyBinding {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (typeof o.name !== "string" || !o.name) return false;
  if (o.ctrl !== undefined && typeof o.ctrl !== "boolean") return false;
  if (o.shift !== undefined && typeof o.shift !== "boolean") return false;
  if (o.sequence !== undefined && typeof o.sequence !== "string") return false;
  return true;
}

export function loadKeybindings(configPath?: string): Keybindings {
  const map: Keybindings = new Map();
  for (const [action, bindings] of DEFAULTS) {
    map.set(action, [...bindings]);
  }

  const userFile = configPath ?? resolve(homedir(), ".helm", "keybindings.json");
  if (existsSync(userFile)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(userFile, "utf-8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return map;
      }
      for (const [action, bindings] of Object.entries(parsed as Record<string, unknown>)) {
        if (map.has(action as KeyAction)) {
          if (Array.isArray(bindings)) {
            const valid = bindings.filter(isValidKeyBinding);
            if (valid.length > 0) {
              map.set(action as KeyAction, valid);
            }
          }
        } else {
          process.stderr.write(`[helm] keybindings: unknown action "${action}", ignored\n`);
        }
      }
    } catch {
      // Non-fatal
    }
  }
  return map;
}

export function matchesBinding(
  key: { name?: string; ctrl?: boolean; shift?: boolean; sequence?: string },
  bindings: KeyBinding[],
): boolean {
  for (const b of bindings) {
    if (b.name !== key.name) continue;
    if ((b.ctrl ?? false) !== (key.ctrl ?? false)) continue;
    if ((b.shift ?? false) !== (key.shift ?? false)) continue;
    if (b.sequence !== undefined && b.sequence !== key.sequence) continue;
    return true;
  }
  return false;
}
