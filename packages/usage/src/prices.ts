// packages/usage/src/prices.ts

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { PriceTable, ModelPrice } from "./types.js";

/** Default price table (per 1M tokens). */
export const DEFAULT_PRICES: PriceTable = {
  deepseek: {
    "deepseek-chat": { input: 0.14, cached: 0.07, output: 0.28 },
    "deepseek-reasoner": { input: 0.55, cached: 0.28, output: 2.19 },
    "deepseek-v4-flash": { input: 0.14, cached: 0.07, output: 0.28 },
    "deepseek-v4-pro": { input: 0.55, cached: 0.28, output: 2.19 },
  },
  anthropic: {
    "claude-sonnet-4": { input: 3.0, cached: 1.5, output: 15.0 },
    "claude-opus-4": { input: 15.0, cached: 7.5, output: 75.0 },
    "claude-haiku-4": { input: 0.25, cached: 0.125, output: 1.25 },
  },
  openai: {
    "gpt-4.1": { input: 2.5, cached: 1.25, output: 10.0 },
    "gpt-4.1-mini": { input: 0.4, cached: 0.2, output: 1.6 },
    "gpt-4o": { input: 2.5, cached: 1.25, output: 10.0 },
    "gpt-4o-mini": { input: 0.15, cached: 0.075, output: 0.6 },
  },
  groq: {
    "llama-3.3-70b-versatile": { input: 0.59, cached: 0.59, output: 0.79 },
  },
  ollama: {
    "qwen2.5-coder": { input: 0, cached: 0, output: 0 },
  },
};

function isValidPriceNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/**
 * Load price table, merging custom prices over defaults atomically.
 *
 * Custom prices file location:
 *   - customPath argument
 *   - HELM_PRICES_FILE env var
 *   - ~/.helm/prices.json
 */
export function loadPriceTable(customPath?: string): PriceTable {
  const table = structuredClone(DEFAULT_PRICES);
  const path = customPath ?? process.env.HELM_PRICES_FILE ?? resolve(homedir(), ".helm", "prices.json");

  try {
    const content = readFileSync(path, "utf-8");
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return table;
    }

    // Build merged updates into a separate clone so partial errors never corrupt `table`
    const next = structuredClone(table);
    for (const [provider, models] of Object.entries(parsed as Record<string, unknown>)) {
      if (!models || typeof models !== "object" || Array.isArray(models)) continue;
      if (!next[provider]) next[provider] = {};
      for (const [model, rawPrice] of Object.entries(models as Record<string, unknown>)) {
        if (!rawPrice || typeof rawPrice !== "object" || Array.isArray(rawPrice)) continue;
        const price = rawPrice as Record<string, unknown>;
        const existing = next[provider]![model];
        const input = isValidPriceNum(price.input) ? price.input : (existing?.input ?? 0);
        const cached = isValidPriceNum(price.cached)
          ? price.cached
          : (existing?.cached ?? input);
        const output = isValidPriceNum(price.output) ? price.output : (existing?.output ?? 0);
        next[provider]![model] = { input, cached, output };
      }
    }
    return next;
  } catch {
    // File missing or invalid — use defaults
    return table;
  }
}

/**
 * Look up price for a provider/model.
 * Returns zero cost for local/mock providers ("ollama", "scripted") and falls
 * back to a generic default otherwise.
 */
export function lookupPrice(table: PriceTable, provider: string, model: string): ModelPrice {
  if (provider === "ollama" || provider === "scripted") {
    return { input: 0, cached: 0, output: 0 };
  }
  return table[provider]?.[model] ?? { input: 0.14, cached: 0.07, output: 0.28 };
}
