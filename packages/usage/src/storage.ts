// packages/usage/src/storage.ts

import {
  appendFileSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  existsSync,
  writeFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UsageRecord, UsageStats, PeriodStats } from "./types.js";

const DAILY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const MS_PER_DAY = 86_400_000;

/**
 * Usage storage — writes usage records to JSONL files.
 *
 * File layout:
 *   ~/.helm/usage/YYYY-MM-DD.jsonl  — daily usage records (UTC dates)
 */
export class UsageStorage {
  private dir: string;

  constructor(dir?: string) {
    this.dir = dir ?? join(homedir(), ".helm", "usage");
    this.ensureDir();
  }

  private ensureDir(): void {
    try {
      if (!existsSync(this.dir)) {
        mkdirSync(this.dir, { recursive: true });
      }
    } catch {
      // Non-fatal
    }
  }

  private today(): string {
    return new Date().toISOString().slice(0, 10);
  }

  /** Write a usage record to today's file. */
  record(entry: UsageRecord): void {
    try {
      const path = join(this.dir, `${this.today()}.jsonl`);
      appendFileSync(path, JSON.stringify(entry) + "\n", "utf-8");
    } catch {
      // Non-fatal
    }
  }

  /** Load all valid usage records for a specific date (skipping corrupt lines). */
  loadDay(date: string): UsageRecord[] {
    try {
      const path = join(this.dir, `${date}.jsonl`);
      if (!existsSync(path)) return [];
      const content = readFileSync(path, "utf-8");
      const records: UsageRecord[] = [];
      for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as UsageRecord;
          if (parsed && typeof parsed === "object" && parsed.tokens && parsed.cost) {
            records.push(parsed);
          }
        } catch {
          // Skip malformed line without losing the rest of the day
        }
      }
      return records;
    } catch {
      return [];
    }
  }

  /** Load usage records for today. */
  loadToday(): UsageRecord[] {
    return this.loadDay(this.today());
  }

  /** Aggregate usage stats for a set of records (counting unique session_id values). */
  aggregate(records: UsageRecord[]): UsageStats {
    if (records.length === 0) {
      const now = new Date().toISOString();
      return {
        sessions: 0,
        total_input_tokens: 0,
        total_cached_tokens: 0,
        total_output_tokens: 0,
        total_reasoning_tokens: 0,
        total_cost: 0,
        period_start: now,
        period_end: now,
      };
    }

    const sessionIds = new Set<string>();
    const timestamps: string[] = [];
    const stats: UsageStats = {
      sessions: 0,
      total_input_tokens: 0,
      total_cached_tokens: 0,
      total_output_tokens: 0,
      total_reasoning_tokens: 0,
      total_cost: 0,
      period_start: records[0]!.timestamp,
      period_end: records[records.length - 1]!.timestamp,
    };

    for (const r of records) {
      if (r.session_id) sessionIds.add(r.session_id);
      if (r.timestamp) timestamps.push(r.timestamp);
      stats.total_input_tokens += r.tokens.input_tokens ?? 0;
      stats.total_cached_tokens += r.tokens.cached_tokens ?? 0;
      stats.total_output_tokens += r.tokens.output_tokens ?? 0;
      stats.total_reasoning_tokens += r.tokens.reasoning_tokens ?? 0;
      stats.total_cost += r.cost.total_cost ?? 0;
    }

    stats.sessions = sessionIds.size || records.length;
    if (timestamps.length > 0) {
      timestamps.sort();
      stats.period_start = timestamps[0]!;
      stats.period_end = timestamps[timestamps.length - 1]!;
    }

    return stats;
  }

  /** Get daily stats for today (UTC). */
  getDailyStats(): PeriodStats {
    return this.aggregate(this.loadToday());
  }

  /** Get rolling 7-day stats (today and the preceding 6 UTC days). */
  getWeeklyStats(): PeriodStats {
    const now = new Date();
    const allRecords: UsageRecord[] = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i),
      );
      const dateStr = d.toISOString().slice(0, 10);
      const records = this.loadDay(dateStr);
      for (const r of records) {
        allRecords.push(r);
      }
    }
    return this.aggregate(allRecords);
  }

  /** Get monthly stats (all records for current UTC month, sorted by filename). */
  getMonthlyStats(): PeriodStats {
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = String(now.getUTCMonth() + 1).padStart(2, "0");
    const prefix = `${year}-${month}`;

    try {
      const files = readdirSync(this.dir)
        .filter((f) => f.startsWith(prefix) && f.endsWith(".jsonl"))
        .sort();

      let allRecords: UsageRecord[] = [];
      for (const file of files) {
        const records = this.loadDay(file.replace(/\.jsonl$/, ""));
        allRecords = allRecords.concat(records);
      }

      return this.aggregate(allRecords);
    } catch {
      return this.aggregate([]);
    }
  }

  /**
   * Remove usage records older than `days` days from storage using atomic
   * temp-file + rename rewrites (and deleting empty day files).
   * Returns the total number of records removed.
   */
  pruneOlderThan(days: number): number {
    if (typeof days !== "number" || !Number.isFinite(days) || days < 0) {
      return 0;
    }

    const cutoffMs = Date.now() - days * MS_PER_DAY;
    let totalRemoved = 0;

    let files: string[];
    try {
      files = readdirSync(this.dir).sort();
    } catch {
      return 0;
    }

    for (const file of files) {
      const match = DAILY_FILE_RE.exec(file);
      if (!match) continue;
      const dateStr = match[1]!;
      const filePath = join(this.dir, file);
      const records = this.loadDay(dateStr);
      if (records.length === 0) continue;

      const fallbackMs = Date.parse(`${dateStr}T23:59:59.999Z`);
      const kept: UsageRecord[] = [];
      let removedInFile = 0;

      for (const rec of records) {
        const parsedMs = Date.parse(rec.timestamp);
        const recMs = Number.isFinite(parsedMs) ? parsedMs : fallbackMs;
        if (Number.isFinite(recMs) && recMs < cutoffMs) {
          removedInFile += 1;
        } else {
          kept.push(rec);
        }
      }

      if (removedInFile === 0) continue;

      if (kept.length === 0) {
        try {
          unlinkSync(filePath);
          totalRemoved += removedInFile;
        } catch {
          // Non-fatal
        }
        continue;
      }

      const tmpPath = join(
        this.dir,
        `.${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`,
      );
      try {
        const content = kept.map((r) => JSON.stringify(r)).join("\n") + "\n";
        writeFileSync(tmpPath, content, "utf-8");
        renameSync(tmpPath, filePath);
        totalRemoved += removedInFile;
      } catch {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup failure
        }
      }
    }

    return totalRemoved;
  }
}
