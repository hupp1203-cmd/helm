// packages/usage/src/tracker.ts

import type { TokenUsage, CostBreakdown, BudgetConfig, BudgetCheckResult, UsageRecord, PriceTable, ModelPrice } from "./types.js";
import { calculateCost } from "./cost.js";
import { lookupPrice, loadPriceTable, normalizeModelName } from "./prices.js";
import { checkBudget, loadBudgetConfig } from "./budget.js";
import { UsageStorage } from "./storage.js";

/** Options for creating a UsageTracker. */
export interface UsageTrackerOptions {
  /** Price table (loaded from file if not provided). */
  priceTable?: PriceTable;
  /** Budget configuration. */
  budgetConfig?: BudgetConfig;
  /** Usage storage directory. */
  storageDir?: string;
  /** Whether cost tracking is enabled. */
  enabled?: boolean;
}

/**
 * UsageTracker — tracks token usage, calculates costs, checks budgets.
 *
 * Usage:
 *   const tracker = new UsageTracker({ provider: 'deepseek', model: 'deepseek-chat' });
 *   tracker.recordTokens({ input_tokens: 100, cached_tokens: 50, output_tokens: 200 });
 *   console.log(tracker.formatStatus());
 */
export class UsageTracker {
  private provider: string;
  private model: string;
  private priceTable: PriceTable;
  private budgetConfig: BudgetConfig;
  private storage: UsageStorage;
  private enabled: boolean;

  /** Session start time. */
  private startTime: Date;
  /** Current session tokens. */
  private sessionTokens: TokenUsage = {
    input_tokens: 0,
    cached_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
  };
  /** Current session cost. */
  private sessionCost: CostBreakdown = {
    input_cost: 0,
    cached_cost: 0,
    output_cost: 0,
    reasoning_cost: 0,
    total_cost: 0,
  };
  /** Session ID. */
  private sessionId: string;
  /** Number of turns recorded in this session. */
  private turnCount = 0;
  /** Accumulated unrounded cache savings in USD across turns. */
  private rawCacheSavingsUsd = 0;
  /** Snapshot of session cost already persisted via saveSession() to avoid double counting. */
  private savedTokens: TokenUsage = {
    input_tokens: 0,
    cached_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
  };
  private savedCost: CostBreakdown = {
    input_cost: 0,
    cached_cost: 0,
    output_cost: 0,
    reasoning_cost: 0,
    total_cost: 0,
  };

  constructor(
    provider: string,
    model: string,
    options: UsageTrackerOptions = {},
  ) {
    this.provider = provider;
    this.model = model;
    this.priceTable = options.priceTable ?? loadPriceTable();
    this.budgetConfig = options.budgetConfig ?? loadBudgetConfig();
    this.storage = new UsageStorage(options.storageDir);
    this.enabled = options.enabled !== false;
    this.startTime = new Date();
    this.sessionId = `session-${Date.now()}`;
  }

  /** Get active model name. */
  getModel(): string {
    return this.model;
  }

  /** Get active provider name. */
  getProvider(): string {
    return this.provider;
  }

  /** Switch active model (and optionally provider) mid-session without retroactively re-pricing prior turns. */
  setModel(model: string, provider?: string): void {
    const trimmed = model.trim();
    if (!trimmed) throw new Error("Model name must be non-empty");
    this.model = trimmed;
    if (provider !== undefined && provider.trim()) {
      this.provider = provider.trim();
    }
  }

  /** Get current price for this tracker's model. */
  getPrice(): ModelPrice {
    return lookupPrice(this.priceTable, this.provider, this.model);
  }

  /**
   * Record token usage from an API response using incremental cost calculation.
   * Optional `override` prices this turn using a different provider/model
   * (e.g., a fallback provider turn) without mutating the primary session model.
   * Returns the incremental CostBreakdown for this turn (zero-cost if disabled).
   */
  recordTokens(
    tokens: TokenUsage,
    override?: { provider?: string; model?: string },
  ): CostBreakdown {
    if (!this.enabled) {
      return {
        input_cost: 0,
        cached_cost: 0,
        output_cost: 0,
        reasoning_cost: 0,
        total_cost: 0,
      };
    }

    this.turnCount += 1;
    this.sessionTokens.input_tokens += tokens.input_tokens;
    this.sessionTokens.cached_tokens += tokens.cached_tokens;
    const cacheCreation = Math.max(0, tokens.cache_creation_tokens ?? 0);
    if (cacheCreation > 0) {
      this.sessionTokens.cache_creation_tokens =
        (this.sessionTokens.cache_creation_tokens ?? 0) + cacheCreation;
    }
    this.sessionTokens.output_tokens += tokens.output_tokens;
    this.sessionTokens.reasoning_tokens += tokens.reasoning_tokens;

    const effectiveProvider = override?.provider?.trim() || this.provider;
    const effectiveModel = override?.model?.trim()
      ? normalizeModelName(override.model)
      : this.model;
    const price =
      effectiveProvider === this.provider && effectiveModel === this.model
        ? this.getPrice()
        : lookupPrice(this.priceTable, effectiveProvider, effectiveModel);
    const deltaCost = calculateCost(tokens, price);
    this.sessionCost.input_cost = roundCost(this.sessionCost.input_cost + deltaCost.input_cost);
    this.sessionCost.cached_cost = roundCost(this.sessionCost.cached_cost + deltaCost.cached_cost);
    if (deltaCost.cache_write_cost !== undefined && deltaCost.cache_write_cost > 0) {
      this.sessionCost.cache_write_cost = roundCost(
        (this.sessionCost.cache_write_cost ?? 0) + deltaCost.cache_write_cost,
      );
    }
    this.sessionCost.output_cost = roundCost(this.sessionCost.output_cost + deltaCost.output_cost);
    this.sessionCost.reasoning_cost = roundCost(this.sessionCost.reasoning_cost + deltaCost.reasoning_cost);
    this.sessionCost.total_cost = roundCost(this.sessionCost.total_cost + deltaCost.total_cost);

    if (tokens.cached_tokens > 0 && price.input > price.cached) {
      this.rawCacheSavingsUsd += (tokens.cached_tokens / 1_000_000) * (price.input - price.cached);
    }

    return { ...deltaCost };
  }

  /** Get number of recorded turns in this session. */
  getTurnCount(): number {
    return this.turnCount;
  }

  /** Get prompt cache hit rate in [0, 1] for this session. */
  getCacheHitRate(): number {
    if (this.sessionTokens.input_tokens <= 0 || this.sessionTokens.cached_tokens <= 0) {
      return 0;
    }
    return Math.min(1, Math.max(0, this.sessionTokens.cached_tokens / this.sessionTokens.input_tokens));
  }

  /** Get current session tokens. */
  getSessionTokens(): TokenUsage {
    return { ...this.sessionTokens };
  }

  /** Get current session cost. */
  getSessionCost(): CostBreakdown {
    return { ...this.sessionCost };
  }

  /** Get session duration in milliseconds. */
  getSessionDurationMs(): number {
    return Date.now() - this.startTime.getTime();
  }

  /** Check if current cost is within budget without double-counting persisted deltas. */
  checkBudget(): BudgetCheckResult {
    const dailyStats = this.storage.getDailyStats();
    const monthlyStats = this.storage.getMonthlyStats();
    const unsavedCost = Math.max(0, this.sessionCost.total_cost - this.savedCost.total_cost);

    return checkBudget(
      this.budgetConfig,
      this.sessionCost.total_cost,
      dailyStats.total_cost + unsavedCost,
      monthlyStats.total_cost + unsavedCost,
    );
  }

  /** Save unsaved session delta to storage (safe to call multiple times). */
  saveSession(): void {
    if (!this.enabled) return;

    const unsavedCacheCreation =
      (this.sessionTokens.cache_creation_tokens ?? 0) -
      (this.savedTokens.cache_creation_tokens ?? 0);
    const deltaTokens: TokenUsage = {
      input_tokens: this.sessionTokens.input_tokens - this.savedTokens.input_tokens,
      cached_tokens: this.sessionTokens.cached_tokens - this.savedTokens.cached_tokens,
      ...(unsavedCacheCreation > 0 ? { cache_creation_tokens: unsavedCacheCreation } : {}),
      output_tokens: this.sessionTokens.output_tokens - this.savedTokens.output_tokens,
      reasoning_tokens: this.sessionTokens.reasoning_tokens - this.savedTokens.reasoning_tokens,
    };
    const unsavedCacheWriteCost = roundCost(
      (this.sessionCost.cache_write_cost ?? 0) - (this.savedCost.cache_write_cost ?? 0),
    );
    const deltaCost: CostBreakdown = {
      input_cost: roundCost(this.sessionCost.input_cost - this.savedCost.input_cost),
      cached_cost: roundCost(this.sessionCost.cached_cost - this.savedCost.cached_cost),
      ...(unsavedCacheWriteCost > 0 ? { cache_write_cost: unsavedCacheWriteCost } : {}),
      output_cost: roundCost(this.sessionCost.output_cost - this.savedCost.output_cost),
      reasoning_cost: roundCost(this.sessionCost.reasoning_cost - this.savedCost.reasoning_cost),
      total_cost: roundCost(this.sessionCost.total_cost - this.savedCost.total_cost),
    };

    const hasDelta =
      deltaTokens.input_tokens > 0 ||
      deltaTokens.cached_tokens > 0 ||
      unsavedCacheCreation > 0 ||
      deltaTokens.output_tokens > 0 ||
      deltaTokens.reasoning_tokens > 0 ||
      deltaCost.total_cost > 0;
    if (!hasDelta) return;

    const record: UsageRecord = {
      session_id: this.sessionId,
      timestamp: new Date().toISOString(),
      model: this.model,
      provider: this.provider,
      tokens: deltaTokens,
      cost: deltaCost,
      duration_ms: this.getSessionDurationMs(),
    };

    this.storage.record(record);
    this.savedTokens = { ...this.sessionTokens };
    this.savedCost = { ...this.sessionCost };
  }

  /** Format session status for display. */
  formatSessionStatus(): string {
    const tokens = this.sessionTokens;
    const cost = this.sessionCost;
    const duration = this.getSessionDurationMs();
    const cacheInfo =
      tokens.input_tokens > 0 && tokens.cached_tokens > 0
        ? `cached: ${tokens.cached_tokens}, ${(this.getCacheHitRate() * 100).toFixed(1)}%`
        : `cached: ${tokens.cached_tokens}`;
    const bodyRows = [
      `Model:         ${this.model}`,
      `Input tokens:  ${tokens.input_tokens} (${cacheInfo})`,
      `Output tokens: ${tokens.output_tokens}`,
      `Reasoning:     ${tokens.reasoning_tokens}`,
      `Total cost:    $${cost.total_cost.toFixed(6)}`,
      `Duration:      ${formatDuration(duration)}`,
    ];
    const width = Math.max(46, ...bodyRows.map((text) => text.length + 2));
    const row = (text: string) => `│ ${text.padEnd(width - 2)} │`;

    const lines = [
      `╭─ Session Usage ${"─".repeat(width - 16)}╮`,
      ...bodyRows.map(row),
      `╰${"─".repeat(width)}╯`,
    ];

    return lines.join("\n");
  }

  /**
   * Format detailed per-component USD cost breakdown (input, cached, optional cache write,
   * output, reasoning), cache hit percentage, and estimated prompt cache savings in USD.
   */
  formatCostBreakdown(): string {
    const tokens = this.sessionTokens;
    const cost = this.sessionCost;
    const cacheCreation = tokens.cache_creation_tokens ?? 0;
    const cacheWriteCost = cost.cache_write_cost ?? 0;
    const uncachedInput = Math.max(0, tokens.input_tokens - tokens.cached_tokens - cacheCreation);
    const cacheHitPct = `${(this.getCacheHitRate() * 100).toFixed(1)}%`;
    const cacheSavings = roundCost(this.rawCacheSavingsUsd);

    const fmtTok = (n: number) => `${n.toLocaleString("en-US")} tok`;
    const componentRows: Array<[string, string, string]> = [
      ["Input:", fmtTok(uncachedInput), `$${cost.input_cost.toFixed(6)}`],
      ["Cached read:", fmtTok(tokens.cached_tokens), `$${cost.cached_cost.toFixed(6)}`],
    ];
    if (cacheCreation > 0 || cacheWriteCost > 0) {
      componentRows.push(["Cache write:", fmtTok(cacheCreation), `$${cacheWriteCost.toFixed(6)}`]);
    }
    componentRows.push(
      ["Output:", fmtTok(tokens.output_tokens), `$${cost.output_cost.toFixed(6)}`],
      ["Reasoning:", fmtTok(tokens.reasoning_tokens), `$${cost.reasoning_cost.toFixed(6)}`],
    );

    const tokColWidth = Math.max(...componentRows.map(([, tok]) => tok.length));
    const formattedComponents = componentRows.map(
      ([label, tok, usd]) => `${label.padEnd(15)}${tok.padEnd(tokColWidth + 3)}${usd}`,
    );

    const headerRows = [
      `Model:         ${this.provider}/${this.model}`,
      `Turns:         ${this.turnCount}`,
    ];
    const summaryRows = [
      `Total cost:    $${cost.total_cost.toFixed(6)}`,
      `Cache hit:     ${cacheHitPct}`,
      `Cache savings: $${cacheSavings.toFixed(6)}`,
    ];

    const allTextRows = [...headerRows, ...formattedComponents, ...summaryRows];
    const width = Math.max(48, ...allTextRows.map((text) => text.length + 2));
    const row = (text: string) => `│ ${text.padEnd(width - 2)} │`;
    const divider = `│ ${"─".repeat(width - 2)} │`;

    return [
      `╭─ Cost Breakdown ${"─".repeat(width - 17)}╮`,
      ...headerRows.map(row),
      divider,
      ...formattedComponents.map(row),
      divider,
      ...summaryRows.map(row),
      `╰${"─".repeat(width)}╯`,
    ].join("\n");
  }

  /** Format daily status for display using the daily limit ratio specifically. */
  formatDailyStatus(): string {
    const stats = this.storage.getDailyStats();
    const unsavedCost = Math.max(0, this.sessionCost.total_cost - this.savedCost.total_cost);
    const totalDailyCost = stats.total_cost + unsavedCost;
    const width = 46;
    const row = (text: string) => `│ ${text.padEnd(width - 2)} │`;

    let budgetInfo = "No limit";
    if (this.budgetConfig.daily_limit !== undefined && this.budgetConfig.daily_limit > 0) {
      const dailyRatio = totalDailyCost / this.budgetConfig.daily_limit;
      budgetInfo = `$${this.budgetConfig.daily_limit.toFixed(2)} (${(dailyRatio * 100).toFixed(1)}% used)`;
    } else if (this.budgetConfig.daily_limit === 0) {
      budgetInfo = "$0.00";
    }

    const lines = [
      `╭─ Daily Usage ${"─".repeat(width - 14)}╮`,
      row(`Sessions:      ${stats.sessions}`),
      row(`Total cost:    $${totalDailyCost.toFixed(4)}`),
      row(`Budget:        ${budgetInfo}`),
      `╰${"─".repeat(width)}╯`,
    ];

    return lines.join("\n");
  }

  /** Get daily stats. */
  getDailyStats() {
    return this.storage.getDailyStats();
  }

  /** Get rolling 7-day weekly stats. */
  getWeeklyStats() {
    return this.storage.getWeeklyStats();
  }

  /** Get monthly stats. */
  getMonthlyStats() {
    return this.storage.getMonthlyStats();
  }

  /** Prune stored usage records older than `days` days; returns removed record count. */
  pruneUsage(days: number): number {
    return this.storage.pruneOlderThan(days);
  }
}

/** Round cost to 6 decimal places to avoid IEEE 754 drift. */
function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** Format duration in ms to human readable. */
function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);

  if (hours > 0) {
    return `${hours}h ${minutes % 60}m ${seconds % 60}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds % 60}s`;
  }
  return `${seconds}s`;
}
