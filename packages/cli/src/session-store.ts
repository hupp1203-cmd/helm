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

function atomicWriteJson(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  renameSync(tmpPath, filePath);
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
      return Array.isArray(parsed) ? (parsed as SessionIndexEntry[]) : [];
    } catch {
      return [];
    }
  }

  private writeIndex(entries: SessionIndexEntry[]): void {
    this.ensureDir();
    atomicWriteJson(this.indexPath, entries);
  }

  private assertSafeId(id: string): void {
    if (!SAFE_ID_RE.test(id) || id.includes("..")) {
      throw new Error(`Invalid session id: "${id}"`);
    }
  }

  private sessionFile(id: string): string {
    this.assertSafeId(id);
    return join(this.dir, `${id}.json`);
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
    index.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    this.writeIndex(index);
  }

  list(opts: { workspaceRoot?: string; limit?: number } = {}): SessionIndexEntry[] {
    let entries = this.readIndex();
    if (opts.workspaceRoot) {
      const target = resolve(opts.workspaceRoot);
      entries = entries.filter((e) => resolve(e.workspaceRoot) === target);
    }
    entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (opts.limit !== undefined && opts.limit > 0) {
      return entries.slice(0, opts.limit);
    }
    return entries;
  }

  load(idOrPrefix: string): SavedSession | null {
    const query = idOrPrefix.trim();
    if (!query || query.includes("..") || query.includes("/") || query.includes("\\")) {
      return null;
    }

    const index = this.readIndex();
    const exact = index.find((e) => e.id === query);
    let targetId = exact?.id;

    if (!targetId) {
      const matches = index.filter((e) => e.id.startsWith(query));
      if (matches.length > 1) {
        throw new Error(`Ambiguous session prefix "${query}" matches ${matches.length} sessions`);
      }
      targetId = matches[0]?.id ?? (SAFE_ID_RE.test(query) ? query : undefined);
    }

    if (!targetId) return null;
    const file = this.sessionFile(targetId);
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, "utf-8")) as SavedSession;
    } catch {
      return null;
    }
  }

  latest(workspaceRoot?: string): SavedSession | null {
    const entries = this.list({ workspaceRoot, limit: 1 });
    if (entries.length === 0) return null;
    return this.load(entries[0]!.id);
  }

  remove(idOrPrefix: string): boolean {
    const session = this.load(idOrPrefix);
    if (!session) return false;
    const file = this.sessionFile(session.id);
    if (existsSync(file)) {
      unlinkSync(file);
    }
    const nextIndex = this.readIndex().filter((e) => e.id !== session.id);
    this.writeIndex(nextIndex);
    return true;
  }

  formatMarkdown(session: SavedSession): string {
    const lines: string[] = [
      `# ${session.title || session.id}`,
      "",
      `- **Session ID**: \`${session.id}\``,
      `- **Workspace**: \`${session.workspaceRoot}\``,
      `- **Provider / Model**: \`${session.provider}\` / \`${session.model}\``,
      `- **Turns**: ${session.turnCount}`,
      `- **Cost**: $${session.costUsd.toFixed(6)}`,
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
            lines.push(`- \`${tc.name}(${JSON.stringify(tc.args)})\``);
          }
          lines.push("");
        }
      } else if (msg.role === "tool") {
        lines.push(`### Tool Result (\`${msg.toolCallId}\`)`, "", "```", msg.content, "```", "");
      }
    }

    return lines.join("\n").trimEnd() + "\n";
  }
}
