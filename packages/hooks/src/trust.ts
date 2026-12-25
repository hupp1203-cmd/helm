// packages/hooks/src/trust.ts

import {
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  existsSync,
  mkdirSync,
  statSync,
  lstatSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { resolve, dirname, isAbsolute } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { TrustEntry } from "./types.js";

const INTERPRETERS = new Set([
  "node", "sh", "bash", "zsh", "dash", "python", "python3", "ruby", "perl", "bun", "deno", "tsx",
]);
const HASH_HEX_RE = /^[0-9a-f]{16}$/;
const MAX_HASH_FILE_BYTES = 10 * 1024 * 1024;

function canonicalizePath(filePath: string): string {
  const resolved = resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Returns the single absolute executable/script path if the entire command is just
 * one absolute path token (not an absolute interpreter invoking a relative script
 * like `/usr/bin/node ./hook.js`), else null.
 */
function getSingleAbsolutePath(command: string): string | null {
  const tokens = splitCommandTokens(command);
  if (tokens.length === 1 && isAbsolute(tokens[0]!)) {
    return tokens[0]!;
  }
  return null;
}

/**
 * Trust registry for hook commands.
 *
 * Stores trust entries in ~/.helm/trust.json.
 * Trust is based on command string (+ optional canonical projectRoot scope) + raw file content hash.
 */
export class TrustRegistry {
  private entries: Map<string, TrustEntry> = new Map();
  private filePath: string;
  private projectRoot?: string;

  constructor(homeDir?: string, projectRoot?: string) {
    const home = canonicalizePath(homeDir ?? homedir());
    this.filePath = resolve(home, ".helm", "trust.json");
    this.projectRoot = projectRoot ? canonicalizePath(projectRoot) : undefined;
    this.load();
  }

  private resolveScope(projectRoot?: string): string | undefined {
    return projectRoot ? canonicalizePath(projectRoot) : this.projectRoot;
  }

  private entryKey(command: string, scope?: string): string {
    const singleAbs = getSingleAbsolutePath(command);
    if (singleAbs !== null) {
      return canonicalizePath(singleAbs);
    }
    if (scope) {
      return `${scope}\0${command}`;
    }
    return command;
  }

  private lookupEntry(command: string, scope?: string): TrustEntry | undefined {
    const key = this.entryKey(command, scope);
    return (
      this.entries.get(key) ??
      (getSingleAbsolutePath(command) !== null ? this.entries.get(command) : undefined)
    );
  }

  /** Check if a command is trusted (scope + hash match). */
  isTrusted(command: string, projectRoot?: string): boolean {
    if (!command || command.trim().length === 0) return false;
    const scope = this.resolveScope(projectRoot);
    const entry = this.lookupEntry(command, scope);
    if (!entry || !entry.trusted) return false;
    if (entry.projectRoot) {
      if (!scope || canonicalizePath(entry.projectRoot) !== scope) {
        return false;
      }
    }

    const currentHash = hashCommand(command, scope);
    return entry.hash === currentHash;
  }

  /** Trust a command. Records path + content hash (+ canonical projectRoot for scoped commands). */
  trust(command: string, projectRoot?: string): void {
    if (!command || command.trim().length === 0) return;
    const scope = this.resolveScope(projectRoot);
    const hash = hashCommand(command, scope);
    const key = this.entryKey(command, scope);
    const singleAbs = getSingleAbsolutePath(command) !== null;
    const entry: TrustEntry = {
      command,
      hash,
      trusted: true,
      trustedAt: new Date().toISOString(),
      ...(scope && !singleAbs ? { projectRoot: scope } : {}),
    };
    this.entries.set(key, entry);
    this.save();
  }

  /** Revoke trust for a command. Returns true if an entry was updated. */
  untrust(command: string, projectRoot?: string): boolean {
    if (!command || command.trim().length === 0) return false;
    const scope = this.resolveScope(projectRoot);
    const existing = this.lookupEntry(command, scope);
    if (existing) {
      existing.trusted = false;
      this.save();
      return true;
    }
    return false;
  }

  /** List all trust entries (cloned to prevent external mutation). */
  list(): TrustEntry[] {
    return Array.from(this.entries.values(), (entry) => ({ ...entry }));
  }

  private load(): void {
    try {
      let lstat;
      try {
        lstat = lstatSync(this.filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }
      // Refuse symlinks, non-regular files, or world-writable trust registries
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return;
      }
      if (process.platform !== "win32" && (lstat.mode & 0o002) !== 0) {
        return;
      }

      const content = readFileSync(this.filePath, "utf-8");
      const parsed: unknown = JSON.parse(content);
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const entry = item as Record<string, unknown>;
        if (
          typeof entry.command === "string" &&
          entry.command.trim().length > 0 &&
          typeof entry.hash === "string" &&
          HASH_HEX_RE.test(entry.hash) &&
          typeof entry.trusted === "boolean"
        ) {
          const canonicalProjectRoot =
            typeof entry.projectRoot === "string" && entry.projectRoot.length > 0
              ? canonicalizePath(entry.projectRoot)
              : undefined;
          const trustEntry: TrustEntry = {
            command: entry.command,
            hash: entry.hash,
            trusted: entry.trusted,
            ...(typeof entry.trustedAt === "string" ? { trustedAt: entry.trustedAt } : {}),
            ...(canonicalProjectRoot ? { projectRoot: canonicalProjectRoot } : {}),
          };
          const key = this.entryKey(trustEntry.command, canonicalProjectRoot);
          this.entries.set(key, trustEntry);
        }
      }
    } catch {
      // Corrupted or unreadable file — start fresh
      this.entries.clear();
    }
  }

  private save(): void {
    let tmpPath: string | undefined;
    try {
      const dir = dirname(this.filePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      // Refuse to overwrite a symlink or directory at target path (handles dangling symlinks too)
      try {
        const lstat = lstatSync(this.filePath);
        if (lstat.isSymbolicLink() || lstat.isDirectory()) {
          return;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          return;
        }
      }
      const entries = [...this.entries.values()];
      tmpPath = `${this.filePath}.tmp.${process.pid}.${randomBytes(8).toString("hex")}`;
      writeFileSync(tmpPath, JSON.stringify(entries, null, 2), {
        encoding: "utf-8",
        mode: 0o600,
        flag: "wx",
      });
      renameSync(tmpPath, this.filePath);
      tmpPath = undefined;
    } catch {
      // Non-fatal — trust just won't persist
      if (tmpPath) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Best-effort cleanup
        }
      }
    }
  }
}

/** Simple shell-like token split handling single/double quotes and backslash escapes. */
function splitCommandTokens(command: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
    } else if (quote === '"') {
      if (ch === "\\" && i + 1 < command.length) {
        const next = command[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          cur += next;
          i++;
          continue;
        }
      }
      if (ch === '"') quote = null;
      else cur += ch;
    } else if (ch === "\\" && i + 1 < command.length) {
      cur += command[i + 1]!;
      i++;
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
    const stat = statSync(filePath);
    if (stat.isFile() && stat.size <= MAX_HASH_FILE_BYTES) {
      return readFileSync(filePath);
    }
    return null;
  } catch {
    return null;
  }
}

function resolveCandidateFile(token: string, cwd?: string): string {
  return cwd && !isAbsolute(token) ? resolve(cwd, token) : token;
}

/**
 * Hash a command (and any referenced script file bytes) for trust verification.
 * Returns a 16-char lowercase hex SHA-256 prefix.
 */
export function hashCommand(command: string, cwd?: string): string {
  const hash = createHash("sha256");

  // Direct single-file path command
  const directPath = resolveCandidateFile(command, cwd);
  const directBuf = tryReadRegularFile(directPath);
  if (directBuf) {
    hash.update(directBuf);
    return hash.digest("hex").slice(0, 16);
  }

  // Always include the raw command string so changing flags/args invalidates trust
  hash.update(command);

  const tokens = splitCommandTokens(command);
  if (tokens.length === 0) {
    return hash.digest("hex").slice(0, 16);
  }

  const hashedFiles = new Set<string>();
  const hashTokenIfFile = (token: string) => {
    if (!token || token.startsWith("-")) return;
    const candidate = resolveCandidateFile(token, cwd);
    const canonical = canonicalizePath(candidate);
    if (hashedFiles.has(canonical)) return;
    const buf = tryReadRegularFile(canonical);
    if (buf) {
      hashedFiles.add(canonical);
      hash.update("\0");
      hash.update(buf);
    }
  };

  // If executable itself is a local script/binary file (e.g. `./hook.sh --flag`), hash it
  hashTokenIfFile(tokens[0]!);

  // Detect interpreter (supporting `/usr/bin/env [-S] <interpreter> ...`)
  let idx = 0;
  let bin = tokens[0]!.split("/").pop() ?? tokens[0]!;
  if (bin === "env") {
    idx = 1;
    while (idx < tokens.length && (tokens[idx]!.startsWith("-") || tokens[idx]!.includes("="))) {
      idx++;
    }
    if (idx < tokens.length) {
      bin = tokens[idx]!.split("/").pop() ?? tokens[idx]!;
    }
  }

  if (INTERPRETERS.has(bin)) {
    // Hash every argument (including --flag=path forms) that resolves to an existing regular file
    // (covers e.g. `node --require ./preload.js ./hook.js` and `node --require=./preload.js ./hook.js`)
    for (let i = idx + 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.startsWith("-")) {
        const eqIdx = tok.indexOf("=");
        if (eqIdx > 0 && eqIdx < tok.length - 1) {
          hashTokenIfFile(tok.slice(eqIdx + 1));
        }
      } else {
        hashTokenIfFile(tok);
      }
    }
  }

  return hash.digest("hex").slice(0, 16);
}
