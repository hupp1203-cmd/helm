import * as os from "node:os";
import * as path from "node:path";
import type { WorkspaceGuard } from "./workspace-guard.js";

// ── Dangerous patterns ──────────────────────────────────────────────────────

interface DangerPattern {
  pattern: RegExp;
  description: string;
}

const DANGEROUS_PATTERNS: DangerPattern[] = [
  {
    pattern: /\brm\b[\s\S]*?(?:^|\s)(?:-[a-zA-Z]*r[a-zA-Z]*|--recursive)(?:\s|$)/i,
    description: "recursive delete (rm -rf)",
  },
  { pattern: /\bsudo\b/i, description: "privilege escalation (sudo)" },
  {
    pattern: /\b(curl|wget)\b[\s\S]*?\|\s*(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|k)?sh\b/i,
    description: "pipe to shell",
  },
  {
    pattern: /\b(curl|wget)\b[\s\S]*?\|\s*(?:\/(?:usr\/)?(?:local\/)?bin\/)?node\b/i,
    description: "pipe to shell/node",
  },
  { pattern: /[>|]\s*\/dev\/(sd|hd|nvme|md|dm|loop)/i, description: "write to block device" },
  { pattern: /\bmkfs\b/i, description: "filesystem creation (mkfs)" },
  { pattern: /\bdd\b[\s\S]*?\b(?:if|of)=/i, description: "disk operation (dd)" },
  { pattern: /:\s*\(\s*\)\s*\{/, description: "fork bomb pattern" },
  { pattern: /\b(shutdown|reboot|halt|poweroff|init\s+[06])\b/i, description: "system shutdown/reboot" },
  { pattern: /\b(systemctl|sysctl)\b/i, description: "system control" },
  { pattern: /\b(kill|killall|pkill)\b/i, description: "process killing" },
  { pattern: /\bchown\b/i, description: "file ownership change" },
  { pattern: /\bchgrp\b/i, description: "group ownership change" },
  { pattern: /\b(iptables|nftables|ufw)\b/i, description: "firewall modification" },
  { pattern: /\b(mount|umount)\b/i, description: "filesystem mount/unmount" },
  {
    pattern: /\bfind\b[\s\S]*?(?:^|\s)(?:-exec|-execdir|-ok|-okdir|-delete)(?:\s|$)/i,
    description: "destructive or exec find action",
  },
  {
    pattern: /\b(?:node|tsx)\b[\s\S]*?(?:^|\s)(?:-e|--eval|-p|--print)(?:\s|$|=)/i,
    description: "inline node/tsx code execution",
  },
];

// ── Allowed commands ────────────────────────────────────────────────────────

const ALLOWED_COMMANDS = new Set([
  // File/text operations
  "ls", "cat", "head", "tail", "grep", "find", "wc", "sort", "uniq",
  "echo", "date", "which", "mkdir", "cp", "mv", "touch", "rm",
  "sleep", "chmod", "pwd", "dirname", "basename", "stat", "diff", "tr", "cut",
  // Dev tools
  "node", "npm", "pnpm", "yarn", "git", "tsc", "tsx", "vitest", "npx",
  "eslint", "prettier", "jest", "mocha",
]);

const SYSTEM_BIN_DIRS = new Set(["/bin", "/usr/bin", "/usr/local/bin"]);

// ── Quote-aware shell scanning ──────────────────────────────────────────────

interface ScanResult {
  segments: string[];
  hasPipe: boolean;
  hasChain: boolean;
  hasRedirect: boolean;
  hasCommandSubstitution: boolean;
}

/**
 * Scan and split a command string on shell separators ONLY outside quotes.
 * Also detects unquoted command/process substitutions (except inside single quotes).
 */
function scanCommand(command: string): ScanResult {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasPipe = false;
  let hasChain = false;
  let hasRedirect = false;
  let hasCommandSubstitution = false;

  const pushSegment = () => {
    const trimmed = current.trim();
    if (trimmed) segments.push(trimmed);
    current = "";
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }

    if (ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }

    // Backticks and $(...) execute inside double quotes as well as unquoted
    if (ch === "`") {
      hasCommandSubstitution = true;
    } else if (ch === "$" && next === "(") {
      hasCommandSubstitution = true;
    }

    if (inDouble) {
      current += ch;
      if (ch === '"') inDouble = false;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }

    if ((ch === "<" || ch === ">") && next === "(") {
      hasCommandSubstitution = true;
    }

    if (ch === "&" && next === "&") {
      hasChain = true;
      pushSegment();
      i++;
      continue;
    }
    if (ch === "|" && next === "|") {
      hasChain = true;
      pushSegment();
      i++;
      continue;
    }
    if (ch === "|") {
      hasPipe = true;
      pushSegment();
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") {
      if (ch === ";") hasChain = true;
      pushSegment();
      continue;
    }
    if (ch === "&") {
      // Allow fd redirection like 2>&1 or >&2 without splitting
      const prev = command[i - 1];
      if (prev === ">" || next === ">") {
        current += ch;
        continue;
      }
      hasChain = true;
      pushSegment();
      continue;
    }
    if (ch === ">" || ch === "<") {
      hasRedirect = true;
    }

    current += ch;
  }

  pushSegment();

  return { segments, hasPipe, hasChain, hasRedirect, hasCommandSubstitution };
}

/**
 * Split a single command segment into tokens, preserving quote boundaries so
 * quoted paths like "/etc/passwd" are unquoted accurately for validation.
 */
function tokenizeSegment(segment: string): Array<{ value: string; wasSingleQuoted: boolean }> {
  const tokens: Array<{ value: string; wasSingleQuoted: boolean }> = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasToken = false;
  let wasSingleQuoted = false;

  const flush = () => {
    if (hasToken) {
      tokens.push({ value: current, wasSingleQuoted });
      current = "";
      hasToken = false;
      wasSingleQuoted = false;
    }
  };

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      wasSingleQuoted = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  flush();
  return tokens;
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function isSuspiciousPath(candidate: string): boolean {
  if (!candidate) return false;
  if (candidate === ".." || candidate === "~") return true;
  if (candidate.startsWith("/") || candidate.startsWith("~/") || /^~[A-Za-z0-9._-]+/.test(candidate)) {
    return true;
  }
  if (candidate.includes("../") || candidate.endsWith("/..")) return true;
  if (candidate.startsWith("$HOME") || candidate.startsWith("${HOME}")) return true;
  return false;
}

function expandHome(p: string): { path: string; unknownUser?: boolean } {
  if (p === "~") {
    return { path: os.homedir() };
  }
  if (p.startsWith("~/")) {
    return { path: path.join(os.homedir(), p.slice(2)) };
  }
  if (/^~[A-Za-z0-9._-]+/.test(p)) {
    return { path: p, unknownUser: true };
  }
  if (p === "$HOME" || p === "${HOME}") {
    return { path: os.homedir() };
  }
  if (p.startsWith("$HOME/")) {
    return { path: path.join(os.homedir(), p.slice("$HOME/".length)) };
  }
  if (p.startsWith("${HOME}/")) {
    return { path: path.join(os.homedir(), p.slice("${HOME}/".length)) };
  }
  return { path: p };
}

function extractCandidatePaths(token: string): string[] {
  const candidates: string[] = [];

  // Strip redirection prefixes like 2>/path, >>/path, >/path, </path
  const redirStripped = token.replace(/^\d*(?:>>?|<)/, "");
  if (redirStripped !== token && redirStripped) {
    candidates.push(redirStripped);
  }

  // Extract values attached via = (e.g., --file=/etc/passwd)
  const eqIdx = token.indexOf("=");
  if (eqIdx > 0 && eqIdx < token.length - 1) {
    const val = token.slice(eqIdx + 1);
    if (isSuspiciousPath(val)) {
      candidates.push(val);
    }
  }

  // Short flags with attached paths (e.g., -C/etc)
  const shortFlagMatch = token.match(/^-[A-Za-z](\/.*|~.*|\.\.\/.*)$/);
  if (shortFlagMatch && shortFlagMatch[1]) {
    candidates.push(shortFlagMatch[1]);
  }

  // Redirection attached without space in the middle of a token (e.g., echo>/tmp/pwn)
  const inlineRedir = token.match(/(?:>>?|<)(\S+)/);
  if (inlineRedir && inlineRedir[1]) {
    candidates.push(inlineRedir[1]);
  }

  if (isSuspiciousPath(token)) {
    candidates.push(token);
  }

  return candidates;
}

// ── chmod validation ────────────────────────────────────────────────────────

const SAFE_CHMOD_LONG_FLAGS = new Set([
  "--changes",
  "--silent",
  "--quiet",
  "--verbose",
  "--recursive",
  "--preserve-root",
  "--no-preserve-root",
]);

const REDIRECT_ONLY_TOKEN_RE = /^(?:\d*(?:>>?|<)(?:&\d+)?|\d*>&-)$/;

/**
 * Validate a single chmod mode specification (octal or POSIX symbolic).
 * Returns null if safe, or a human-readable rejection reason if unsafe.
 */
function validateChmodMode(mode: string): string | null {
  if (!mode) {
    return "chmod requires a valid mode";
  }

  // Octal mode (e.g. 755, 644, 600, 0755; rejects 777, 666, 4755, 2755, 6755, 1755, 7, etc.)
  if (/^[0-7]+$/.test(mode)) {
    if (mode.length > 5) {
      return `command contains dangerous pattern: invalid chmod octal mode (${mode})`;
    }
    const val = Number.parseInt(mode, 8);
    if (!Number.isFinite(val) || val > 0o7777) {
      return `command contains dangerous pattern: invalid chmod octal mode (${mode})`;
    }
    const special = (val >> 9) & 0o7;
    if (special !== 0) {
      return `command contains dangerous pattern: chmod SUID/SGID/special permission bits (${mode})`;
    }
    const other = val & 0o7;
    if ((other & 0o2) !== 0) {
      return `command contains dangerous pattern: chmod world-writable permissions (${mode})`;
    }
    return null;
  }

  // Symbolic mode (comma-separated clauses like +x, u+x, a+x, u+rw,go+r, u=rwx,go=rx)
  const clauses = mode.split(",");
  if (clauses.length === 0) {
    return `command contains dangerous pattern: unsupported chmod mode (${mode})`;
  }

  for (const clause of clauses) {
    const match = clause.match(/^([ugoa]*)((?:[+\-=](?:[ugo]|[rwxXst]*))+)$/);
    if (!match) {
      return `command contains dangerous pattern: unsupported chmod mode (${mode})`;
    }
    const who = match[1]!;
    const opsStr = match[2]!;
    const affectsOther = who === "" || who.includes("a") || who.includes("o");

    for (const opMatch of opsStr.matchAll(/([+\-=])([ugo]|[rwxXst]*)/g)) {
      const op = opMatch[1]!;
      const perms = opMatch[2]!;
      if (op === "+" || op === "=") {
        if (perms.includes("s") || perms.includes("t")) {
          return `command contains dangerous pattern: chmod SUID/SGID/special permission bits (${mode})`;
        }
        if (affectsOther && (perms.includes("w") || perms === "u" || perms === "g")) {
          return `command contains dangerous pattern: chmod world-writable permissions (${mode})`;
        }
      }
    }
  }

  return null;
}

/**
 * Validate a chmod command segment: flags, mode safety, and every target file operand.
 * Returns null if safe, or a rejection reason string.
 */
function validateChmodSegment(
  tokens: Array<{ value: string; wasSingleQuoted: boolean }>,
  cmdIdx: number,
  baseDir: string,
  guard: WorkspaceGuard,
): string | null {
  // Strip shell redirections from chmod arguments (they are checked by the general path validator).
  const rawArgs: string[] = [];
  for (let i = cmdIdx + 1; i < tokens.length; i++) {
    const val = tokens[i]!.value;
    if (/^\d*(?:>>?|<)$/.test(val)) {
      // Standalone redirect operator — skip both operator and its filename operand
      i++;
      continue;
    }
    if (REDIRECT_ONLY_TOKEN_RE.test(val) || /^\d*(?:>>?|<)\S+$/.test(val)) {
      continue;
    }
    rawArgs.push(val);
  }

  // Reject --reference or unknown long options anywhere before `--` (GNU getopt permutes options).
  for (const arg of rawArgs) {
    if (arg === "--") break;
    if (arg === "--reference" || arg.startsWith("--reference=")) {
      return "command contains dangerous pattern: chmod --reference is not allowed";
    }
    if (arg.startsWith("--") && !SAFE_CHMOD_LONG_FLAGS.has(arg)) {
      return `chmod option "${arg}" is not allowed`;
    }
  }

  let idx = 0;
  while (idx < rawArgs.length) {
    const arg = rawArgs[idx]!;
    if (arg === "--") {
      idx++;
      break;
    }
    if (SAFE_CHMOD_LONG_FLAGS.has(arg)) {
      idx++;
      continue;
    }
    if (/^-[cfvRHLP]+$/.test(arg)) {
      idx++;
      continue;
    }
    break;
  }

  const mode = rawArgs[idx];
  if (!mode) {
    return "chmod requires a mode and at least one target file";
  }

  const modeError = validateChmodMode(mode);
  if (modeError) {
    return modeError;
  }

  let files = rawArgs.slice(idx + 1);
  if (files[0] === "--") {
    files = files.slice(1);
  }
  if (files.length === 0) {
    return "chmod requires at least one target file";
  }

  for (const file of files) {
    const expanded = expandHome(file);
    if (expanded.unknownUser) {
      return `command references path outside workspace: "${file}"`;
    }
    const resolved = path.resolve(baseDir, expanded.path);
    try {
      guard.validate(resolved);
    } catch {
      return `command references path outside workspace: "${file}"`;
    }
  }

  return null;
}

// ── Result type ─────────────────────────────────────────────────────────────

export interface BashSafetyResult {
  safe: boolean;
  reason?: string;
  warnings?: string[];
}

// ── BashSafety ──────────────────────────────────────────────────────────────

export class BashSafety {
  constructor(private guard: WorkspaceGuard) {}

  check(command: string, cwd?: string): BashSafetyResult {
    const warnings: string[] = [];
    const baseDir = cwd ? path.resolve(this.guard.root, cwd) : this.guard.root;

    // 1. Scan quotes, separators, and command/process substitutions
    const scanned = scanCommand(command);
    if (scanned.hasCommandSubstitution) {
      return {
        safe: false,
        reason: "command contains dangerous pattern: command/process substitution",
        warnings,
      };
    }

    // 2. Check dangerous patterns against the full command string
    for (const { pattern, description } of DANGEROUS_PATTERNS) {
      if (pattern.test(command)) {
        return {
          safe: false,
          reason: `command contains dangerous pattern: ${description}`,
          warnings,
        };
      }
    }

    if (scanned.segments.length === 0) {
      return {
        safe: false,
        reason: "could not determine the command to execute",
        warnings,
      };
    }

    // 3. Validate each segment's command token and referenced paths
    for (const seg of scanned.segments) {
      const tokens = tokenizeSegment(seg);
      if (tokens.length === 0) continue;

      // Find the command token by skipping leading VAR=val env assignments
      let cmdIdx = 0;
      while (cmdIdx < tokens.length && ENV_ASSIGN_RE.test(tokens[cmdIdx]!.value)) {
        cmdIdx++;
      }

      if (cmdIdx >= tokens.length) {
        return {
          safe: false,
          reason: "could not determine the command to execute",
          warnings,
        };
      }

      const cmdToken = tokens[cmdIdx]!.value;
      let cmdBase = cmdToken;
      let isValidatedSystemBin = false;
      // Reject path-qualified binaries (e.g. ./ls, ../echo, /tmp/ls) unless
      // from a standard system binary directory.
      if (cmdToken.includes("/")) {
        const dir = path.posix.dirname(cmdToken);
        const base = path.posix.basename(cmdToken);
        if (!SYSTEM_BIN_DIRS.has(dir) || !ALLOWED_COMMANDS.has(base)) {
          return {
            safe: false,
            reason: `command "${cmdToken}" is not allowed (custom binary paths are denied)`,
            warnings,
          };
        }
        cmdBase = base;
        isValidatedSystemBin = !cmdToken.includes(">") && !cmdToken.includes("<");
      } else if (!ALLOWED_COMMANDS.has(cmdToken)) {
        return {
          safe: false,
          reason: `command "${cmdToken}" is not in the allowlist. Unknown commands are denied by default.`,
          warnings,
        };
      }

      // Strict chmod safety validation (blocks world-writable, SUID/SGID/special bits, and outside paths)
      if (cmdBase === "chmod") {
        const chmodError = validateChmodSegment(tokens, cmdIdx, baseDir, this.guard);
        if (chmodError) {
          return {
            safe: false,
            reason: chmodError,
            warnings,
          };
        }
      }

      // Validate all candidate paths across all tokens in the segment
      for (let i = 0; i < tokens.length; i++) {
        if (i === cmdIdx && isValidatedSystemBin) {
          continue;
        }
        const tok = tokens[i]!;
        const candidates = extractCandidatePaths(tok.value);
        for (const rawCandidate of candidates) {
          if (tok.wasSingleQuoted && (rawCandidate.startsWith("$HOME") || rawCandidate.startsWith("${HOME}"))) {
            continue;
          }
          // Skip URLs (http://, https://) and redirect fd targets like &1
          if (/^https?:\/\//i.test(rawCandidate) || /^&\d+$/.test(rawCandidate)) {
            continue;
          }
          // Skip regex/glob-only non-path tokens that start with .. unless containing slash or exact ".."
          const expanded = expandHome(rawCandidate);
          if (expanded.unknownUser) {
            return {
              safe: false,
              reason: `command references path outside workspace: "${rawCandidate}"`,
              warnings,
            };
          }
          const resolved = path.resolve(baseDir, expanded.path);
          try {
            this.guard.validate(resolved);
          } catch {
            return {
              safe: false,
              reason: `command references path outside workspace: "${rawCandidate}"`,
              warnings,
            };
          }
        }
      }
    }

    // 4. Warn about shell features for awareness
    if (scanned.hasPipe) {
      warnings.push("command uses pipes");
    }
    if (scanned.hasChain) {
      warnings.push("command chains multiple sub-commands");
    }
    if (scanned.hasRedirect) {
      warnings.push("command redirects output to a file");
    }

    return {
      safe: true,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }
}
