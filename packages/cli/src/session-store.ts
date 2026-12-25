import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { MessageRecord } from "@helm/runtime";

export interface SavedSession {
  id: string;
  title: string;
  workspaceRoot: string;
  provider: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  costUsd: number;
  messages: MessageRecord[];
}

export interface SessionIndexEntry {
  id: string;
  title: string;
  workspaceRoot: string;
  provider: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  costUsd: number;
  messageCount: number;
}

const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;
let tmpWriteSeq = 0;

function isSafeId(id: string): boolean {
  return SAFE_ID_RE.test(id) && !id.includes("..");
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const suffix = `${process.pid}.${Date.now()}.${++tmpWriteSeq}.${randomBytes(3).toString("hex")}`;
  const tmpPath = `${filePath}.tmp.${suffix}`;
  try {
    writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

function normalizeIndexEntry(raw: unknown): SessionIndexEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== "string" || !isSafeId(o.id)) return null;
  return {
    id: o.id,
    title: typeof o.title === "string" ? o.title : "",
    workspaceRoot: typeof o.workspaceRoot === "string" ? o.workspaceRoot : "",
    provider: typeof o.provider === "string" ? o.provider : "",
    model: typeof o.model === "string" ? o.model : "",
    createdAt: typeof o.createdAt === "string" ? o.createdAt : "",
    updatedAt: typeof o.updatedAt === "string" ? o.updatedAt : "",
    turnCount: typeof o.turnCount === "number" && Number.isFinite(o.turnCount) ? o.turnCount : 0,
    costUsd: typeof o.costUsd === "number" && Number.isFinite(o.costUsd) ? o.costUsd : 0,
    messageCount: typeof o.messageCount === "number" && Number.isFinite(o.messageCount) ? o.messageCount : 0,
  };
}

function isValidSavedSession(raw: unknown): raw is SavedSession {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  return typeof o.id === "string" && isSafeId(o.id) && Array.isArray(o.messages);
}

function compareUpdatedDesc(a: SessionIndexEntry, b: SessionIndexEntry): number {
  return (b.updatedAt || "").localeCompare(a.updatedAt || "");
}

function markdownFenceFor(content: string): string {
  const matches = content.match(/`+/g);
  const longest = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  return "`".repeat(Math.max(3, longest + 1));
}

function defaultSessionsDir(): string {
  return process.env.HELM_SESSIONS_DIR ?? join(homedir(), ".helm", "sessions");
}

export class SessionStore {
  readonly dir: string;
  private readonly indexPath: string;

  constructor(dir?: string) {
    this.dir = resolve(dir ?? defaultSessionsDir());
    this.indexPath = join(this.dir, "index.json");
  }

  private ensureDir(): void {
    if (!existsSync(this.dir)) {
      mkdirSync(this.dir, { recursive: true });
    }
  }

  private readIndex(): SessionIndexEntry[] {
    if (!existsSync(this.indexPath)) return [];
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.indexPath, "utf-8"));
      if (!Array.isArray(parsed)) return [];
      const valid: SessionIndexEntry[] = [];
      for (const item of parsed) {
        const entry = normalizeIndexEntry(item);
        if (entry) valid.push(entry);
      }
      return valid;
    } catch {
      return [];
    }
  }

  private writeIndex(entries: SessionIndexEntry[]): void {
    this.ensureDir();
    atomicWriteJson(this.indexPath, entries);
  }

  private assertSafeId(id: string): void {
    if (!isSafeId(id)) {
      throw new Error(`Invalid session id: "${id}"`);
    }
  }

  private sessionFile(id: string): string {
    this.assertSafeId(id);
    return join(this.dir, `${id}.json`);
  }

  private resolveTargetId(idOrPrefix: string, index: SessionIndexEntry[]): string | undefined {
    const query = idOrPrefix.trim();
    if (!query || query.includes("..") || query.includes("/") || query.includes("\\")) {
      return undefined;
    }

    const exact = index.find((e) => e.id === query);
    if (exact) return exact.id;

    const matches = index.filter((e) => e.id.startsWith(query));
    if (matches.length > 1) {
      throw new Error(`Ambiguous session prefix "${query}" matches ${matches.length} sessions`);
    }
    return matches[0]?.id ?? (isSafeId(query) ? query : undefined);
  }

  save(session: SavedSession): void {
    this.assertSafeId(session.id);
    this.ensureDir();
    atomicWriteJson(this.sessionFile(session.id), session);

    const entry: SessionIndexEntry = {
      id: session.id,
      title: session.title,
      workspaceRoot: resolve(session.workspaceRoot),
      provider: session.provider,
      model: session.model,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      turnCount: session.turnCount,
      costUsd: session.costUsd,
      messageCount: session.messages.length,
    };

    const index = this.readIndex().filter((e) => e.id !== session.id);
    index.push(entry);
    index.sort(compareUpdatedDesc);
    this.writeIndex(index);
  }

  list(opts: { workspaceRoot?: string; limit?: number } = {}): SessionIndexEntry[] {
    let entries = this.readIndex();
    if (opts.workspaceRoot) {
      const target = resolve(opts.workspaceRoot);
      entries = entries.filter((e) => Boolean(e.workspaceRoot) && resolve(e.workspaceRoot) === target);
    }
    entries.sort(compareUpdatedDesc);
    if (opts.limit !== undefined && opts.limit > 0) {
      return entries.slice(0, opts.limit);
    }
    return entries;
  }

  load(idOrPrefix: string): SavedSession | null {
    const index = this.readIndex();
    const targetId = this.resolveTargetId(idOrPrefix, index);
    if (!targetId) return null;
    const file = this.sessionFile(targetId);
    if (!existsSync(file)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
      return isValidSavedSession(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  latest(workspaceRoot?: string): SavedSession | null {
    const entries = this.list({ workspaceRoot });
    for (const entry of entries) {
      const session = this.load(entry.id);
      if (session) return session;
    }
    return null;
  }

  remove(idOrPrefix: string): boolean {
    const index = this.readIndex();
    const targetId = this.resolveTargetId(idOrPrefix, index);
    if (!targetId) return false;

    const file = this.sessionFile(targetId);
    const inIndex = index.some((e) => e.id === targetId);
    const fileExists = existsSync(file);
    if (!inIndex && !fileExists) return false;

    if (fileExists) {
      unlinkSync(file);
    }
    if (inIndex) {
      this.writeIndex(index.filter((e) => e.id !== targetId));
    }
    return true;
  }

  search(
    query: string,
    opts: { workspaceRoot?: string; limit?: number } = {},
  ): SessionIndexEntry[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const entries = this.list({ workspaceRoot: opts.workspaceRoot });
    const matched: SessionIndexEntry[] = [];

    for (const entry of entries) {
      const metaHit =
        entry.id.toLowerCase().includes(q) ||
        entry.title.toLowerCase().includes(q) ||
        entry.model.toLowerCase().includes(q) ||
        entry.provider.toLowerCase().includes(q);
      if (metaHit) {
        matched.push(entry);
        continue;
      }
      const full = this.load(entry.id);
      if (full) {
        const msgHit = full.messages.some(
          (m) => typeof m.content === "string" && m.content.toLowerCase().includes(q),
        );
        if (msgHit) {
          matched.push(entry);
        }
      }
    }

    if (opts.limit !== undefined && opts.limit > 0) {
      return matched.slice(0, opts.limit);
    }
    return matched;
  }

  prune(opts: {
    keep?: number;
    olderThanDays?: number;
    workspaceRoot?: string;
    nowMs?: number;
  }): { removed: string[]; kept: number } {
    const { keep, olderThanDays, workspaceRoot } = opts;
    if (keep === undefined && olderThanDays === undefined) {
      return { removed: [], kept: this.list({ workspaceRoot }).length };
    }

    const nowMs = opts.nowMs ?? Date.now();
    const cutoffMs =
      olderThanDays !== undefined && Number.isFinite(olderThanDays) && olderThanDays > 0
        ? nowMs - olderThanDays * 86_400_000
        : undefined;

    const fullIndex = this.readIndex();
    const targetWs = workspaceRoot ? resolve(workspaceRoot) : undefined;

    const scoped = fullIndex
      .filter((e) => !targetWs || (Boolean(e.workspaceRoot) && resolve(e.workspaceRoot) === targetWs))
      .sort(compareUpdatedDesc);

    const toRemove = new Set<string>();
    for (let i = 0; i < scoped.length; i++) {
      const entry = scoped[i]!;
      const overKeep = keep !== undefined && i >= keep;
      let tooOld = false;
      if (cutoffMs !== undefined) {
        const ts = Date.parse(entry.updatedAt || entry.createdAt);
        if (Number.isFinite(ts) && ts < cutoffMs) {
          tooOld = true;
        }
      }
      if (overKeep || tooOld) {
        toRemove.add(entry.id);
      }
    }

    const removed: string[] = [];
    for (const id of toRemove) {
      const file = this.sessionFile(id);
      if (existsSync(file)) {
        try {
          unlinkSync(file);
        } catch {
          // ignore cleanup failure
        }
      }
      removed.push(id);
    }

    if (toRemove.size > 0) {
      const remaining = fullIndex.filter((e) => !toRemove.has(e.id));
      this.writeIndex(remaining);
    }

    return {
      removed,
      kept: scoped.length - toRemove.size,
    };
  }

  formatMarkdown(session: SavedSession): string {
    const costUsd = typeof session.costUsd === "number" && Number.isFinite(session.costUsd)
      ? session.costUsd
      : 0;
    const lines: string[] = [
      `# ${session.title || session.id}`,
      "",
      `- **Session ID**: \`${session.id}\``,
      `- **Workspace**: \`${session.workspaceRoot}\``,
      `- **Provider / Model**: \`${session.provider}\` / \`${session.model}\``,
      `- **Turns**: ${session.turnCount}`,
      `- **Cost**: $${costUsd.toFixed(6)}`,
      `- **Updated**: ${session.updatedAt}`,
      "",
      "---",
      "",
    ];

    for (const msg of session.messages) {
      if (msg.role === "system") continue;
      if (msg.role === "user") {
        lines.push("## User", "", msg.content, "");
      } else if (msg.role === "assistant") {
        lines.push("## Assistant", "");
        if (msg.content) lines.push(msg.content, "");
        if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
          lines.push("Tool calls:");
          for (const tc of msg.toolCalls as Array<{ name: string; args: unknown }>) {
            let serializedArgs = "{}";
            try {
              serializedArgs = JSON.stringify(tc.args);
            } catch {
              serializedArgs = "[unserializable]";
            }
            lines.push(`- \`${tc.name}(${serializedArgs})\``);
          }
          lines.push("");
        }
      } else if (msg.role === "tool") {
        const fence = markdownFenceFor(msg.content);
        lines.push(`### Tool Result (\`${msg.toolCallId}\`)`, "", fence, msg.content, fence, "");
      }
    }

    return lines.join("\n").trimEnd() + "\n";
  }
}

