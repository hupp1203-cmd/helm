// packages/usage/src/cost.test.ts

import { describe, it, expect } from "vitest";
import { calculateCost, formatCost, formatTokens } from "./cost.js";
import type { TokenUsage, ModelPrice } from "./types.js";

const DEEPSEEK_PRICE: ModelPrice = { input: 0.14, cached: 0.07, output: 0.28 };

describe("calculateCost", () => {
  it("calculates basic input/output cost", () => {
    const tokens: TokenUsage = {
      input_tokens: 1000,
      cached_tokens: 0,
      output_tokens: 500,
      reasoning_tokens: 0,
    };

    const cost = calculateCost(tokens, DEEPSEEK_PRICE);

    // input: 1000/1M * 0.14 = 0.00014
    // output: 500/1M * 0.28 = 0.00014
    expect(cost.input_cost).toBeCloseTo(0.00014, 6);
    expect(cost.output_cost).toBeCloseTo(0.00014, 6);
    expect(cost.total_cost).toBeCloseTo(0.00028, 6);
  });

  it("applies cache discount", () => {
    const tokens: TokenUsage = {
      input_tokens: 1000,
      cached_tokens: 500,
      output_tokens: 0,
      reasoning_tokens: 0,
    };

    const cost = calculateCost(tokens, DEEPSEEK_PRICE);

    // non-cached input: 500/1M * 0.14 = 0.00007
    // cached: 500/1M * 0.07 = 0.000035
    expect(cost.input_cost).toBeCloseTo(0.00007, 6);
    expect(cost.cached_cost).toBeCloseTo(0.000035, 6);
    expect(cost.total_cost).toBeCloseTo(0.000105, 6);
  });

  it("handles reasoning tokens", () => {
    const tokens: TokenUsage = {
      input_tokens: 0,
      cached_tokens: 0,
      output_tokens: 100,
      reasoning_tokens: 200,
    };

    const cost = calculateCost(tokens, DEEPSEEK_PRICE);

    // output: 100/1M * 0.28 = 0.000028
    // reasoning: 200/1M * 0.28 = 0.000056
    expect(cost.output_cost).toBeCloseTo(0.000028, 6);
    expect(cost.reasoning_cost).toBeCloseTo(0.000056, 6);
  });

  it("handles zero tokens", () => {
    const tokens: TokenUsage = {
      input_tokens: 0,
      cached_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
    };

    const cost = calculateCost(tokens, DEEPSEEK_PRICE);
    expect(cost.total_cost).toBe(0);
  });

  it("handles more cached than input", () => {
    const tokens: TokenUsage = {
      input_tokens: 100,
      cached_tokens: 200,
      output_tokens: 0,
      reasoning_tokens: 0,
    };

    const cost = calculateCost(tokens, DEEPSEEK_PRICE);

    // non-cached input: max(0, 100-200) = 0
    expect(cost.input_cost).toBe(0);
    // cached: 200/1M * 0.07
    expect(cost.cached_cost).toBeCloseTo(0.000014, 6);
  });

  it("omits cache_write_cost when cache_creation_tokens is undefined", () => {
    const cost = calculateCost(
      { input_tokens: 1_000_000, cached_tokens: 0, output_tokens: 0, reasoning_tokens: 0 },
      DEEPSEEK_PRICE,
    );
    expect(cost.cache_write_cost).toBeUndefined();
    expect(cost.total_cost).toBeCloseTo(0.14, 6);
  });

  it("returns cache_write_cost of 0 when cache_creation_tokens is 0", () => {
    const cost = calculateCost(
      {
        input_tokens: 1_000_000,
        cached_tokens: 0,
        cache_creation_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
      },
      DEEPSEEK_PRICE,
    );
    expect(cost.cache_write_cost).toBe(0);
    expect(cost.total_cost).toBeCloseTo(0.14, 6);
  });

  it("defaults cacheWrite rate to input * 1.25 when cacheWrite is omitted", () => {
    const price: ModelPrice = { input: 3.0, cached: 0.3, output: 15.0 };
    const cost = calculateCost(
      {
        input_tokens: 1_000_000,
        cached_tokens: 200_000,
        cache_creation_tokens: 400_000,
        output_tokens: 100_000,
        reasoning_tokens: 0,
      },
      price,
    );
    // uncached input: 400k / 1M * 3.0 = 1.20
    // cached read: 200k / 1M * 0.3 = 0.06
    // cache write: 400k / 1M * (3.0 * 1.25 = 3.75) = 1.50
    // output: 100k / 1M * 15.0 = 1.50
    // total: 4.26
    expect(cost.input_cost).toBeCloseTo(1.2, 6);
    expect(cost.cached_cost).toBeCloseTo(0.06, 6);
    expect(cost.cache_write_cost).toBeCloseTo(1.5, 6);
    expect(cost.output_cost).toBeCloseTo(1.5, 6);
    expect(cost.total_cost).toBeCloseTo(4.26, 6);
  });

  it("uses explicit cacheWrite rate when provided on ModelPrice", () => {
    const price: ModelPrice = { input: 3.0, cached: 0.3, cacheWrite: 6.0, output: 15.0 };
    const cost = calculateCost(
      {
        input_tokens: 1_000_000,
        cached_tokens: 0,
        cache_creation_tokens: 500_000,
        output_tokens: 0,
        reasoning_tokens: 0,
      },
      price,
    );
    // uncached: 500k * 3.0 = 1.50; cacheWrite: 500k * 6.0 = 3.00 => 4.50
    expect(cost.input_cost).toBeCloseTo(1.5, 6);
    expect(cost.cache_write_cost).toBeCloseTo(3.0, 6);
    expect(cost.total_cost).toBeCloseTo(4.5, 6);
  });
});

describe("formatCost", () => {
  it("formats small costs with 6 decimals", () => {
    expect(formatCost(0.000123)).toBe("$0.000123");
  });

  it("formats medium costs with 4 decimals", () => {
    expect(formatCost(0.1234)).toBe("$0.1234");
  });

  it("formats large costs with 2 decimals", () => {
    expect(formatCost(12.34)).toBe("$12.34");
  });
});

describe("formatTokens", () => {
  it("formats with commas", () => {
    expect(formatTokens(1234567)).toBe("1,234,567");
  });

  it("handles small numbers", () => {
    expect(formatTokens(42)).toBe("42");
  });
});
