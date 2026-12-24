// ── Checkpoint Types ──────────────────────────────────────────────────────

export type CheckpointType = "file_edit" | "prompt" | "session_start";

export type RestoreAction =
  | "code+conversation"
  | "conversation"
  | "code"
  | "summarize_from"
  | "summarize_up_to";

export interface FileSnapshot {
  path: string;
  content: string;
  hash: string;
  /** False when the file did not exist before the edit (restore removes it). */
  existed?: boolean;
  /** Snapshot content encoding (default: "utf-8"). */
  encoding?: "utf-8" | "base64";
  /** POSIX file permission bits. */
  mode?: number;
}

export interface Checkpoint {
  id: string;
  sessionId: string;
  timestamp: number;
  type: CheckpointType;
  files: FileSnapshot[];
  conversationIndex: number;
  promptText?: string;
  description?: string;
}

export interface CheckpointIndexEntry {
  id: string;
  sessionId: string;
  timestamp: number;
  type: CheckpointType;
  fileCount: number;
  conversationIndex: number;
  description?: string;
}

export interface CheckpointSummary {
  id: string;
  summaryText: string;
  messageCountBefore: number;
  messageCountAfter: number;
}

export interface CheckpointStoreOptions {
  checkpointDir?: string;
  retentionDays?: number;
}

export interface CheckpointManagerOptions {
  sessionId: string;
  checkpointDir?: string;
  retentionDays?: number;
  enabled?: boolean;
  /** Maximum file size in bytes to snapshot (default 1MB). */
  maxFileSize?: number;
  /** Optional workspace root to enforce path containment on restore. */
  workspaceRoot?: string;
}

export interface RestoreResult {
  action: RestoreAction;
  checkpointId: string;
  filesRestored: string[];
  filesRemoved?: string[];
  errors?: Array<{ path: string; error: string }>;
  conversationIndex: number;
  /** For summarize_from / summarize_up_to actions, indicates the message slice boundary. */
  summarizeRange?: { mode: "from" | "up_to"; boundaryIndex: number };
}

export interface CheckpointListEntry {
  id: string;
  sessionId?: string;
  type: CheckpointType;
  timestamp: number;
  description: string;
  fileCount: number;
  conversationIndex: number;
}
