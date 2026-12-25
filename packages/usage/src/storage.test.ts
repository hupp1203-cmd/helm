// packages/usage/src/storage.test.ts

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { UsageStorage } from "./storage.js";
import type { UsageRecord } from "./types.js";

const SAMPLE_RECORD: UsageRecord = {
  session_id: "test-123",
  timestamp: "2026-07-12T10:00:00Z",
  model: "deepseek-chat",
  provider: "deepseek",
  tokens: {
    input_tokens: 1000,
    cached_tokens: 500,
    output_tokens: 500,
    reasoning_tokens: 0,
  },
  cost: {
    input_cost: 0.00007,
    cached_cost: 0.000035,
    output_cost: 0.00014,
    reasoning_cost: 0,
    total_cost: 0.000245,
  },
  duration_ms: 5000,
};

describe("UsageStorage", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "helm-usage-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("creates directory on construction", () => {
    const storage = new UsageStorage(join(tempDir, "usage"));
    // Directory should exist
    storage.record(SAMPLE_RECORD);
    const records = storage.loadToday();
    expect(records.length).toBeGreaterThan(0);
  });

  it("records and loads usage", () => {
    const storage = new UsageStorage(tempDir);
    storage.record(SAMPLE_RECORD);

    const records = storage.loadToday();
    expect(records).toHaveLength(1);
    expect(records[0]!.session_id).toBe("test-123");
    expect(records[0]!.cost.total_cost).toBe(0.000245);
  });

  it("appends multiple records", () => {
    const storage = new UsageStorage(tempDir);
    storage.record(SAMPLE_RECORD);
    storage.record({ ...SAMPLE_RECORD, session_id: "test-456" });

    const records = storage.loadToday();
    expect(records).toHaveLength(2);
  });

  it("aggregates stats correctly", () => {
    const storage = new UsageStorage(tempDir);
    storage.record(SAMPLE_RECORD);
    storage.record({
      ...SAMPLE_RECORD,
      session_id: "test-456",
      tokens: { input_tokens: 2000, cached_tokens: 0, output_tokens: 1000, reasoning_tokens: 0 },
      cost: { input_cost: 0.00028, cached_cost: 0, output_cost: 0.00028, reasoning_cost: 0, total_cost: 0.00056 },
    });

    const stats = storage.getDailyStats();
    expect(stats.sessions).toBe(2);
    expect(stats.total_input_tokens).toBe(3000);
    expect(stats.total_output_tokens).toBe(1500);
    expect(stats.total_cost).toBeCloseTo(0.000805, 6);
  });

  it("returns empty stats for no records", () => {
    const storage = new UsageStorage(tempDir);
    const stats = storage.getDailyStats();
    expect(stats.sessions).toBe(0);
    expect(stats.total_cost).toBe(0);
  });

  it("loads monthly stats in ESM without crashing and counts unique sessions", () => {
    const storage = new UsageStorage(tempDir);
    storage.record({ ...SAMPLE_RECORD, session_id: "sess-a", timestamp: "2026-12-01T10:00:00Z" });
    storage.record({ ...SAMPLE_RECORD, session_id: "sess-a", timestamp: "2026-12-01T11:00:00Z" });
    storage.record({ ...SAMPLE_RECORD, session_id: "sess-b", timestamp: "2026-12-01T12:00:00Z" });

    const monthly = storage.getMonthlyStats();
    expect(monthly.sessions).toBe(2);
    expect(monthly.total_input_tokens).toBe(3000);
    expect(monthly.period_start).toBe("2026-12-01T10:00:00Z");
    expect(monthly.period_end).toBe("2026-12-01T12:00:00Z");
  });

  it("skips corrupt JSONL lines instead of dropping the whole day", async () => {
    const { writeFileSync } = await import("node:fs");
    const today = new Date().toISOString().slice(0, 10);
    writeFileSync(
      join(tempDir, `${today}.jsonl`),
      `${JSON.stringify(SAMPLE_RECORD)}\n{not valid json\n${JSON.stringify({ ...SAMPLE_RECORD, session_id: "good-2" })}\n`,
    );
    const storage = new UsageStorage(tempDir);
    const records = storage.loadToday();
    expect(records).toHaveLength(2);
  });

  it("computes rolling 7-day weekly stats excluding older records", async () => {
    const { writeFileSync } = await import("node:fs");
    const utcDayOffset = (daysAgo: number) => {
      const now = new Date();
      const d = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo, 12, 0, 0),
      );
      return { dateStr: d.toISOString().slice(0, 10), iso: d.toISOString() };
    };

    const today = utcDayOffset(0);
    const threeDaysAgo = utcDayOffset(3);
    const sixDaysAgo = utcDayOffset(6);
    const eightDaysAgo = utcDayOffset(8);

    writeFileSync(
      join(tempDir, `${today.dateStr}.jsonl`),
      JSON.stringify({ ...SAMPLE_RECORD, session_id: "s-today", timestamp: today.iso }) + "\n",
    );
    writeFileSync(
      join(tempDir, `${threeDaysAgo.dateStr}.jsonl`),
      JSON.stringify({ ...SAMPLE_RECORD, session_id: "s-3d", timestamp: threeDaysAgo.iso }) + "\n",
    );
    writeFileSync(
      join(tempDir, `${sixDaysAgo.dateStr}.jsonl`),
      JSON.stringify({ ...SAMPLE_RECORD, session_id: "s-6d", timestamp: sixDaysAgo.iso }) + "\n",
    );
    // Outside rolling 7-day window — must NOT be included
    writeFileSync(
      join(tempDir, `${eightDaysAgo.dateStr}.jsonl`),
      JSON.stringify({ ...SAMPLE_RECORD, session_id: "s-8d", timestamp: eightDaysAgo.iso }) + "\n",
    );

    const storage = new UsageStorage(tempDir);
    const weekly = storage.getWeeklyStats();
    expect(weekly.sessions).toBe(3);
    expect(weekly.total_input_tokens).toBe(3000);
    expect(weekly.total_cost).toBeCloseTo(0.000245 * 3, 6);
    expect(weekly.period_start).toBe(sixDaysAgo.iso);
    expect(weekly.period_end).toBe(today.iso);
  });

  it("prunes records older than N days via atomic rewrite and deletes emptied day files", async () => {
    const { writeFileSync, existsSync, readdirSync } = await import("node:fs");
    const nowMs = Date.now();
    const oldIso = new Date(nowMs - 40 * 86_400_000).toISOString();
    const oldDay = oldIso.slice(0, 10);
    const recentIso = new Date(nowMs - 2 * 86_400_000).toISOString();
    const recentDay = recentIso.slice(0, 10);

    // Entirely old day file (2 records -> file deleted)
    writeFileSync(
      join(tempDir, `${oldDay}.jsonl`),
      [
        JSON.stringify({ ...SAMPLE_RECORD, session_id: "old-1", timestamp: oldIso }),
        JSON.stringify({ ...SAMPLE_RECORD, session_id: "old-2", timestamp: oldIso }),
      ].join("\n") + "\n",
    );
    // Mixed day file (1 old record + 1 recent record -> atomically rewritten with 1 kept)
    writeFileSync(
      join(tempDir, `${recentDay}.jsonl`),
      [
        JSON.stringify({ ...SAMPLE_RECORD, session_id: "old-mixed", timestamp: oldIso }),
        JSON.stringify({ ...SAMPLE_RECORD, session_id: "recent-1", timestamp: recentIso }),
      ].join("\n") + "\n",
    );
    // Non-usage file must stay untouched
    writeFileSync(join(tempDir, "notes.txt"), "keep me", "utf-8");

    const storage = new UsageStorage(tempDir);
    expect(storage.pruneOlderThan(-1)).toBe(0);
    expect(storage.pruneOlderThan(Number.NaN)).toBe(0);

    const removed = storage.pruneOlderThan(30);
    expect(removed).toBe(3);
    expect(existsSync(join(tempDir, `${oldDay}.jsonl`))).toBe(false);
    expect(existsSync(join(tempDir, "notes.txt"))).toBe(true);

    const remaining = storage.loadDay(recentDay);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.session_id).toBe("recent-1");

    // No stray .tmp files left behind
    const filesLeft = readdirSync(tempDir);
    expect(filesLeft.some((f) => f.includes(".tmp."))).toBe(false);
  });
});
