// packages/hooks/src/trust.ts

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, dirname, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import type { TrustEntry } from "./types.js";

const INTERPRETERS = new Set([
  "node", "sh", "bash", "zsh", "dash", "python", "python3", "ruby", "perl", "bun", "deno", "tsx",
]);

/**
 * Trust registry for hook commands.
 *
 * Stores trust entries in ~/.helm/trust.json.
 * Trust is based on command string (+ optional projectRoot scope) + raw file content hash.
 */
export class TrustRegistry {
  private entries: Map<string, TrustEntry> = new Map();
  private filePath: string;
  private projectRoot?: string;

  constructor(homeDir?: string, projectRoot?: string) {
    const home = homeDir ?? homedir();
    this.filePath = resolve(home, ".helm", "trust.json");
    this.projectRoot = projectRoot ? resolve(projectRoot) : undefined;
    this.load();
  }

  private entryKey(command: string, projectRoot?: string): string {
    const scope = projectRoot ? resolve(projectRoot) : this.projectRoot;
    if (scope && !isAbsolute(command)) {
      return `${scope}\0${command}`;
    }
    return command;
  }

  /** Check if a command is trusted (scope + hash match). */
  isTrusted(command: string, projectRoot?: string): boolean {
    const scope = projectRoot ? resolve(projectRoot) : this.projectRoot;
    const entry =
      this.entries.get(this.entryKey(command, scope)) ??
      (isAbsolute(command) ? this.entries.get(command) : undefined);
    if (!entry || !entry.trusted) return false;
    if (entry.projectRoot && scope && resolve(entry.projectRoot) !== scope) {
      return false;
    }

    const currentHash = hashCommand(command, scope);
    return entry.hash === currentHash;
  }

  /** Trust a command. Records path + content hash (+ projectRoot for relative commands). */
  trust(command: string, projectRoot?: string): void {
    const scope = projectRoot ? resolve(projectRoot) : this.projectRoot;
    const hash = hashCommand(command, scope);
    const key = this.entryKey(command, scope);
    const entry: TrustEntry = {
      command,
      hash,
      trusted: true,
      trustedAt: new Date().toISOString(),
      ...(scope && !isAbsolute(command) ? { projectRoot: scope } : {}),
    };
    this.entries.set(key, entry);
    this.save();
  }

  /** Revoke trust for a command. Returns true if an entry was updated. */
  untrust(command: string, projectRoot?: string): boolean {
    const scope = projectRoot ? resolve(projectRoot) : this.projectRoot;
    const key = this.entryKey(command, scope);
    const existing = this.entries.get(key) ?? (isAbsolute(command) ? this.entries.get(command) : undefined);
    if (existing) {
      existing.trusted = false;
      this.save();
      return true;
    }
    return false;
  }

  /** List all trust entries. */
  list(): TrustEntry[] {
    return [...this.entries.values()];
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const content = readFileSync(this.filePath, "utf-8");
      const parsed: unknown = JSON.parse(content);
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const entry = item as Record<string, unknown>;
        if (
          typeof entry.command === "string" &&
          entry.command.length > 0 &&
          typeof entry.hash === "string" &&
          typeof entry.trusted === "boolean"
        ) {
          const trustEntry: TrustEntry = {
            command: entry.command,
            hash: entry.hash,
            trusted: entry.trusted,
            ...(typeof entry.trustedAt === "string" ? { trustedAt: entry.trustedAt } : {}),
            ...(typeof entry.projectRoot === "string" ? { projectRoot: entry.projectRoot } : {}),
          };
          const key = trustEntry.projectRoot && !isAbsolute(trustEntry.command)
            ? `${resolve(trustEntry.projectRoot)}\0${trustEntry.command}`
            : trustEntry.command;
          this.entries.set(key, trustEntry);
        }
      }
    } catch {
      // Corrupted file — start fresh
    }
  }

  private save(): void {
    try {
      const dir = dirname(this.filePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      const entries = [...this.entries.values()];
      const tmpPath = `${this.filePath}.tmp.${process.pid}`;
      writeFileSync(tmpPath, JSON.stringify(entries, null, 2), "utf-8");
      renameSync(tmpPath, this.filePath);
    } catch {
      // Non-fatal — trust just won't persist
    }
  }
}

/** Simple shell-like token split handling single/double quotes. */
function splitCommandTokens(command: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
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
  return tokens;
}

function tryReadRegularFile(filePath: string): Buffer | null {
  try {
    if (statSync(filePath).isFile()) {
      return readFileSync(filePath);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Hash a command (and any referenced script file bytes) for trust verification.
 * Returns a 16-char lowercase hex SHA-256 prefix.
 */
export function hashCommand(command: string, cwd?: string): string {
  const hash = createHash("sha256");

  // Direct file path command
  const directPath = cwd && !isAbsolute(command) ? resolve(cwd, command) : command;
  const directBuf = tryReadRegularFile(directPath);
  if (directBuf) {
    hash.update(directBuf);
    return hash.digest("hex").slice(0, 16);
  }

  // Always include the raw command string so changing flags/args invalidates trust
  hash.update(command);

  // If invoking an interpreter with a script file (e.g. `node ./hook.js`), also hash the script bytes
  const tokens = splitCommandTokens(command);
  if (tokens.length >= 2) {
    const bin = tokens[0]!.split("/").pop() ?? tokens[0]!;
    if (INTERPRETERS.has(bin)) {
      const scriptArg = tokens.slice(1).find((t) => !t.startsWith("-"));
      if (scriptArg) {
        const scriptPath = cwd && !isAbsolute(scriptArg) ? resolve(cwd, scriptArg) : scriptArg;
        const scriptBuf = tryReadRegularFile(scriptPath);
        if (scriptBuf) {
          hash.update("\0");
          hash.update(scriptBuf);
        }
      }
    }
  }

  return hash.digest("hex").slice(0, 16);
}
