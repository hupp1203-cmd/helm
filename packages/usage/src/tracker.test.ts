// packages/usage/src/tracker.test.ts

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { UsageTracker } from "./tracker.js";
import type { BudgetConfig, PriceTable } from "./types.js";

const TEST_PRICES: PriceTable = {
  deepseek: {
    "deepseek-chat": { input: 0.14, cached: 0.07, output: 0.28 },
  },
};

const TEST_BUDGET: BudgetConfig = {
  session_limit: 1.0,
  daily_limit: 10.0,
  warning_threshold: 0.8,
};

describe("UsageTracker", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "helm-tracker-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("records tokens and calculates cost", () => {
    const tracker = new UsageTracker("deepseek", "deepseek-chat", {
      priceTable: TEST_PRICES,
      storageDir: tempDir,
    });

    tracker.recordTokens({
      input_tokens: 1000,
      cached_tokens: 500,
      output_tokens: 500,
      reasoning_tokens: 0,
    });

    const tokens = tracker.getSessionTokens();
    expect(tokens.input_tokens).toBe(1000);
    expect(tokens.cached_tokens).toBe(500);
    expect(tokens.output_tokens).toBe(500);

    const cost = tracker.getSessionCost();
    expect(cost.total_cost).toBeGreaterThan(0);
  });

  it("accumulates tokens across calls", () => {
    const tracker = new UsageTracker("deepseek", "deepseek-chat", {
      priceTable: TEST_PRICES,
      storageDir: tempDir,
    });

    tracker.recordTokens({ input_tokens: 100, cached_tokens: 0, output_tokens: 50, reasoning_tokens: 0 });
    tracker.recordTokens({ input_tokens: 200, cached_tokens: 100, output_tokens: 100, reasoning_tokens: 0 });

    const tokens = tracker.getSessionTokens();
    expect(tokens.input_tokens).toBe(300);
    expect(tokens.cached_tokens).toBe(100);
    expect(tokens.output_tokens).toBe(150);
  });

  it("checks budget correctly", () => {
    const tracker = new UsageTracker("deepseek", "deepseek-chat", {
      priceTable: TEST_PRICES,
      budgetConfig: TEST_BUDGET,
      storageDir: tempDir,
    });

    // Under budget
    tracker.recordTokens({ input_tokens: 100, cached_tokens: 0, output_tokens: 100, reasoning_tokens: 0 });
    const result = tracker.checkBudget();
    expect(result.ok).toBe(true);
  });

  it("saves session to storage", () => {
    const tracker = new UsageTracker("deepseek", "deepseek-chat", {
      priceTable: TEST_PRICES,
      storageDir: tempDir,
    });

    tracker.recordTokens({ input_tokens: 100, cached_tokens: 0, output_tokens: 50, reasoning_tokens: 0 });
    tracker.saveSession();

    const stats = tracker.getDailyStats();
    expect(stats.sessions).toBe(1);
    expect(stats.total_input_tokens).toBe(100);
  });

  it("formats session status", () => {
    const tracker = new UsageTracker("deepseek", "deepseek-chat", {
      priceTable: TEST_PRICES,
      storageDir: tempDir,
    });

    tracker.recordTokens({ input_tokens: 1234, cached_tokens: 567, output_tokens: 2345, reasoning_tokens: 0 });
    const status = tracker.formatSessionStatus();

    expect(status).toContain("deepseek-chat");
    expect(status).toContain("1234");
    expect(status).toContain("2345");
  });

  it("formats daily status", () => {
    const tracker = new UsageTracker("deepseek", "deepseek-chat", {
      priceTable: TEST_PRICES,
      budgetConfig: TEST_BUDGET,
      storageDir: tempDir,
    });

    const status = tracker.formatDailyStatus();
    expect(status).toContain("Daily Usage");
  });

  it("respects enabled flag", () => {
    const tracker = new UsageTracker("deepseek", "deepseek-chat", {
      priceTable: TEST_PRICES,
      storageDir: tempDir,
      enabled: false,
    });

    tracker.recordTokens({ input_tokens: 100, cached_tokens: 0, output_tokens: 50, reasoning_tokens: 0 });

    // Should not record anything
    const tokens = tracker.getSessionTokens();
    expect(tokens.input_tokens).toBe(0);
  });

  it("tracks session duration", () => {
    const tracker = new UsageTracker("deepseek", "deepseek-chat", {
      priceTable: TEST_PRICES,
      storageDir: tempDir,
    });

    const duration = tracker.getSessionDurationMs();
    expect(duration).toBeGreaterThanOrEqual(0);
  });

  it("does not double-count session cost after saveSession()", () => {
    const tracker = new UsageTracker("deepseek", "deepseek-chat", {
      priceTable: TEST_PRICES,
      budgetConfig: { session_limit: 100, daily_limit: 100, warning_threshold: 0.8 },
      storageDir: tempDir,
    });
    tracker.recordTokens({ input_tokens: 1_000_000, cached_tokens: 0, output_tokens: 0, reasoning_tokens: 0 });
    const costBefore = tracker.getSessionCost().total_cost;
    tracker.saveSession();
    const dailyAfter = tracker.getDailyStats().total_cost;
    expect(dailyAfter).toBeCloseTo(costBefore, 6);
    const dailyStatus = tracker.formatDailyStatus();
    expect(dailyStatus).toContain(`$${dailyAfter.toFixed(4)}`);
  });

  it("preserves prior-turn cost when switching models mid-session via setModel()", () => {
    const prices: PriceTable = {
      deepseek: {
        "cheap-model": { input: 1.0, cached: 0, output: 0 },
        "expensive-model": { input: 10.0, cached: 0, output: 0 },
      },
    };
    const tracker = new UsageTracker("deepseek", "cheap-model", {
      priceTable: prices,
      storageDir: tempDir,
    });
    tracker.recordTokens({ input_tokens: 1_000_000, cached_tokens: 0, output_tokens: 0, reasoning_tokens: 0 });
    expect(tracker.getSessionCost().total_cost).toBeCloseTo(1.0, 6);

    tracker.setModel("expensive-model");
    expect(tracker.getModel()).toBe("expensive-model");
    expect(tracker.getProvider()).toBe("deepseek");

    tracker.recordTokens({ input_tokens: 1_000_000, cached_tokens: 0, output_tokens: 0, reasoning_tokens: 0 });
    // 1M * $1 + 1M * $10 = $11 (NOT 2M * $10 = $20)
    expect(tracker.getSessionCost().total_cost).toBeCloseTo(11.0, 6);
  });

  it("returns incremental per-turn CostBreakdown from recordTokens()", () => {
    const tracker = new UsageTracker("deepseek", "deepseek-chat", {
      priceTable: TEST_PRICES,
      storageDir: tempDir,
    });

    const turn1 = tracker.recordTokens({
      input_tokens: 1_000_000,
      cached_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
    });
    expect(turn1.total_cost).toBeCloseTo(0.14, 6);
    expect(turn1.input_cost).toBeCloseTo(0.14, 6);

    const turn2 = tracker.recordTokens({
      input_tokens: 500_000,
      cached_tokens: 500_000,
      output_tokens: 1_000_000,
      reasoning_tokens: 0,
    });
    // cached: 0.5M * 0.07 = 0.035; output: 1M * 0.28 = 0.28 => 0.315 (incremental, NOT 0.455!)
    expect(turn2.cached_cost).toBeCloseTo(0.035, 6);
    expect(turn2.output_cost).toBeCloseTo(0.28, 6);
    expect(turn2.total_cost).toBeCloseTo(0.315, 6);

    // Cumulative session cost equals sum of incremental turn costs
    expect(tracker.getSessionCost().total_cost).toBeCloseTo(0.14 + 0.315, 6);
  });

  it("returns zero-cost breakdown and does not increment turns when disabled", () => {
    const tracker = new UsageTracker("deepseek", "deepseek-chat", {
      priceTable: TEST_PRICES,
      storageDir: tempDir,
      enabled: false,
    });

    const delta = tracker.recordTokens({
      input_tokens: 1_000_000,
      cached_tokens: 500_000,
      output_tokens: 500_000,
      reasoning_tokens: 100_000,
    });
    expect(delta).toEqual({
      input_cost: 0,
      cached_cost: 0,
      output_cost: 0,
      reasoning_cost: 0,
      total_cost: 0,
    });
    expect(tracker.getTurnCount()).toBe(0);
    expect(tracker.getCacheHitRate()).toBe(0);
  });

  it("tracks turn count and cache hit rate accurately", () => {
    const tracker = new UsageTracker("deepseek", "deepseek-chat", {
      priceTable: TEST_PRICES,
      storageDir: tempDir,
    });

    expect(tracker.getTurnCount()).toBe(0);
    expect(tracker.getCacheHitRate()).toBe(0);

    tracker.recordTokens({ input_tokens: 1000, cached_tokens: 0, output_tokens: 100, reasoning_tokens: 0 });
    expect(tracker.getTurnCount()).toBe(1);
    expect(tracker.getCacheHitRate()).toBe(0);

    tracker.recordTokens({ input_tokens: 3000, cached_tokens: 2000, output_tokens: 200, reasoning_tokens: 0 });
    expect(tracker.getTurnCount()).toBe(2);
    // 2000 / 4000 = 0.5
    expect(tracker.getCacheHitRate()).toBeCloseTo(0.5, 6);

    // Clamps to 1.0 if cached_tokens ever exceeds input_tokens
    tracker.recordTokens({ input_tokens: 0, cached_tokens: 5000, output_tokens: 0, reasoning_tokens: 0 });
    expect(tracker.getTurnCount()).toBe(3);
    expect(tracker.getCacheHitRate()).toBe(1);
  });

  it("shows cache hit percentage in formatSessionStatus() only when input and cached > 0", () => {
    const trackerNoCache = new UsageTracker("deepseek", "deepseek-chat", {
      priceTable: TEST_PRICES,
      storageDir: tempDir,
    });
    trackerNoCache.recordTokens({ input_tokens: 1000, cached_tokens: 0, output_tokens: 100, reasoning_tokens: 0 });
    const statusNoCache = trackerNoCache.formatSessionStatus();
    expect(statusNoCache).toContain("(cached: 0)");
    expect(statusNoCache).not.toContain("%");

    const trackerWithCache = new UsageTracker("cloudbase", "hy4-flash[1m]", {
      storageDir: tempDir,
    });
    trackerWithCache.recordTokens({ input_tokens: 10_000, cached_tokens: 7_500, output_tokens: 2_000, reasoning_tokens: 500 });
    const statusWithCache = trackerWithCache.formatSessionStatus();
    expect(statusWithCache).toContain("hy4-flash[1m]");
    expect(statusWithCache).toContain("(cached: 7500, 75.0%)");
    // Box borders should stay aligned even on wider rows
    const lines = statusWithCache.split("\n");
    const firstLen = lines[0]!.length;
    for (const line of lines) {
      expect(line.length).toBe(firstLen);
    }
  });

  it("formats detailed cost breakdown with cache hit %, cache savings, and optional cache write row", () => {
    const tracker = new UsageTracker("anthropic", "claude-sonnet-4-5", {
      storageDir: tempDir,
    });
    // Turn 1: cache write (200k creation + 100k uncached = 300k total input), 50k output
    const turn1 = tracker.recordTokens({
      input_tokens: 300_000,
      cached_tokens: 0,
      cache_creation_tokens: 200_000,
      output_tokens: 50_000,
      reasoning_tokens: 10_000,
    });
    // uncached: 100k * 3.0 = 0.30; cacheWrite: 200k * 3.75 = 0.75; output: 50k * 15 = 0.75; reasoning: 10k * 15 = 0.15
    expect(turn1.cache_write_cost).toBeCloseTo(0.75, 6);
    expect(turn1.total_cost).toBeCloseTo(1.95, 6);

    // Turn 2: cache read (200k cached + 100k uncached = 300k total input), 20k output
    tracker.recordTokens({
      input_tokens: 300_000,
      cached_tokens: 200_000,
      output_tokens: 20_000,
      reasoning_tokens: 0,
    });
    // Total input = 600k, cached = 200k (33.3%), cache creation = 200k, uncached = 200k
    // Cache savings: (200_000 / 1e6) * (3.0 - 0.3) = 0.540000
    const breakdown = tracker.formatCostBreakdown();
    expect(breakdown).toContain("Cost Breakdown");
    expect(breakdown).toContain("anthropic/claude-sonnet-4-5");
    expect(breakdown).toContain("Turns:         2");
    expect(breakdown).toContain("Input:");
    expect(breakdown).toContain("$0.600000");
    expect(breakdown).toContain("Cached read:");
    expect(breakdown).toContain("$0.060000");
    expect(breakdown).toContain("Cache write:");
    expect(breakdown).toContain("$0.750000");
    expect(breakdown).toContain("Output:");
    expect(breakdown).toContain("$1.050000");
    expect(breakdown).toContain("Reasoning:");
    expect(breakdown).toContain("$0.150000");
    expect(breakdown).toContain("Total cost:    $2.610000");
    expect(breakdown).toContain("Cache hit:     33.3%");
    expect(breakdown).toContain("Cache savings: $0.540000");

    // Verify box borders stay perfectly aligned
    const lines = breakdown.split("\n");
    const width = lines[0]!.length;
    for (const line of lines) {
      expect(line.length).toBe(width);
    }
  });

  it("omits Cache write row in formatCostBreakdown() when cache_creation_tokens is 0 or absent", () => {
    const tracker = new UsageTracker("cloudbase-anthropic", "hy4-flash", {
      storageDir: tempDir,
    });
    tracker.recordTokens({
      input_tokens: 1_000_000,
      cached_tokens: 800_000,
      output_tokens: 100_000,
      reasoning_tokens: 0,
    });
    // Cache savings: (800_000 / 1e6) * (0.07 - 0.003) = 0.8 * 0.067 = 0.053600
    const breakdown = tracker.formatCostBreakdown();
    expect(breakdown).not.toContain("Cache write:");
    expect(breakdown).toContain("Cache hit:     80.0%");
    expect(breakdown).toContain("Cache savings: $0.053600");
  });

  it("persists cache_creation_tokens and cache_write_cost delta in saveSession()", () => {
    const tracker = new UsageTracker("anthropic", "claude-haiku-4-5", {
      storageDir: tempDir,
    });
    tracker.recordTokens({
      input_tokens: 100_000,
      cached_tokens: 0,
      cache_creation_tokens: 100_000,
      output_tokens: 10_000,
      reasoning_tokens: 0,
    });
    tracker.saveSession();
    expect(tracker.getSessionTokens().cache_creation_tokens).toBe(100_000);
    expect(tracker.getSessionCost().cache_write_cost).toBeCloseTo(0.125, 6);
    const daily = tracker.getDailyStats();
    expect(daily.sessions).toBe(1);
    expect(daily.total_cost).toBeCloseTo(0.175, 6);
  });

  it("exposes getWeeklyStats() and pruneUsage(days) on UsageTracker", async () => {
    const { writeFileSync } = await import("node:fs");
    const oldIso = new Date(Date.now() - 45 * 86_400_000).toISOString();
    const oldDay = oldIso.slice(0, 10);
    writeFileSync(
      join(tempDir, `${oldDay}.jsonl`),
      JSON.stringify({
        session_id: "old-sess",
        timestamp: oldIso,
        model: "deepseek-chat",
        provider: "deepseek",
        tokens: { input_tokens: 500, cached_tokens: 0, output_tokens: 100, reasoning_tokens: 0 },
        cost: { input_cost: 0.00007, cached_cost: 0, output_cost: 0.000028, reasoning_cost: 0, total_cost: 0.000098 },
        duration_ms: 1000,
      }) + "\n",
    );

    const tracker = new UsageTracker("deepseek", "deepseek-chat", {
      priceTable: TEST_PRICES,
      storageDir: tempDir,
    });
    tracker.recordTokens({ input_tokens: 1000, cached_tokens: 0, output_tokens: 200, reasoning_tokens: 0 });
    tracker.saveSession();

    const weekly = tracker.getWeeklyStats();
    expect(weekly.sessions).toBe(1);
    expect(weekly.total_input_tokens).toBe(1000);

    expect(tracker.pruneUsage(30)).toBe(1);
    expect(tracker.pruneUsage(30)).toBe(0);
    // Current session stays intact
    expect(tracker.getWeeklyStats().sessions).toBe(1);
  });

  it("prices fallback turns via recordTokens(tokens, override) without mutating primary provider/model", () => {
    const tracker = new UsageTracker("deepseek", "deepseek-chat", {
      storageDir: tempDir,
    });

    // Turn 1: primary deepseek-chat (in $0.14/M, out $0.28/M)
    const t1 = tracker.recordTokens({
      input_tokens: 1_000_000,
      cached_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
    });
    expect(t1.total_cost).toBeCloseTo(0.14, 6);

    // Turn 2: fallback to gemini/gemini-2.5-pro[1m] (in $1.25/M, out $10.0/M)
    const t2 = tracker.recordTokens(
      {
        input_tokens: 1_000_000,
        cached_tokens: 0,
        output_tokens: 100_000,
        reasoning_tokens: 0,
      },
      { provider: "gemini", model: "gemini-2.5-pro[1m]" },
    );
    expect(t2.input_cost).toBeCloseTo(1.25, 6);
    expect(t2.output_cost).toBeCloseTo(1.0, 6);
    expect(t2.total_cost).toBeCloseTo(2.25, 6);

    // Primary provider & model must remain untouched
    expect(tracker.getProvider()).toBe("deepseek");
    expect(tracker.getModel()).toBe("deepseek-chat");

    // Turn 3: back to primary deepseek-chat (no override)
    const t3 = tracker.recordTokens({
      input_tokens: 1_000_000,
      cached_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
    });
    expect(t3.total_cost).toBeCloseTo(0.14, 6);

    // Session totals sum all 3 turns cleanly and persist to daily storage
    expect(tracker.getTurnCount()).toBe(3);
    expect(tracker.getSessionCost().total_cost).toBeCloseTo(2.53, 6);
    tracker.saveSession();
    expect(tracker.getDailyStats().total_cost).toBeCloseTo(2.53, 6);
  });
});
