// packages/usage/src/storage.ts

import { appendFileSync, readFileSync, readdirSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UsageRecord, UsageStats } from "./types.js";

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
  getDailyStats(): UsageStats {
    return this.aggregate(this.loadToday());
  }

  /** Get monthly stats (all records for current UTC month, sorted by filename). */
  getMonthlyStats(): UsageStats {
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
}
