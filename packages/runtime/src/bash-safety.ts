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
  { pattern: /\bchmod\s+[0-7]*7/i, description: "world-writable permissions" },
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
    pattern: /\bnode\b[\s\S]*?(?:^|\s)(?:-e|--eval|-p|--print)(?:\s|$|=)/i,
    description: "inline node code execution",
  },
];

// ── Allowed commands ────────────────────────────────────────────────────────

const ALLOWED_COMMANDS = new Set([
  // File/text operations
  "ls", "cat", "head", "tail", "grep", "find", "wc", "sort", "uniq",
  "echo", "date", "which", "mkdir", "cp", "mv", "touch", "rm",
  "sleep",
  // Dev tools
  "node", "npm", "pnpm", "git", "tsc", "vitest", "npx",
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
      } else if (!ALLOWED_COMMANDS.has(cmdToken)) {
        return {
          safe: false,
          reason: `command "${cmdToken}" is not in the allowlist. Unknown commands are denied by default.`,
          warnings,
        };
      }

      // Validate all candidate paths across all tokens in the segment
      for (let i = 0; i < tokens.length; i++) {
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
