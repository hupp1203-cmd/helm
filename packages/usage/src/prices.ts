// packages/usage/src/prices.ts

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { PriceTable, ModelPrice } from "./types.js";

/** Default price table (per 1M tokens, USD). */
export const DEFAULT_PRICES: PriceTable = {
  cloudbase: {
    // Approx 0.5 / 0.02 / 2 CNY per 1M tokens in USD
    "hy4-flash": { input: 0.07, cached: 0.003, output: 0.28 },
    "hy4.1-flash": { input: 0.07, cached: 0.003, output: 0.28 },
    hy4: { input: 0.85, cached: 0.04, output: 2.5 },
    hy3: { input: 0.4, cached: 0.04, output: 1.6 },
  },
  "cloudbase-anthropic": {
    "hy4-flash": { input: 0.07, cached: 0.003, output: 0.28 },
    "hy4.1-flash": { input: 0.07, cached: 0.003, output: 0.28 },
    hy4: { input: 0.85, cached: 0.04, output: 2.5 },
    hy3: { input: 0.4, cached: 0.04, output: 1.6 },
  },
  deepseek: {
    "deepseek-chat": { input: 0.14, cached: 0.07, output: 0.28 },
    "deepseek-reasoner": { input: 0.55, cached: 0.28, output: 2.19 },
    "deepseek-v4-flash": { input: 0.14, cached: 0.07, output: 0.28 },
    "deepseek-v4-pro": { input: 0.55, cached: 0.28, output: 2.19 },
    "deepseek-v3": { input: 0.27, cached: 0.07, output: 1.1 },
    "deepseek-r1": { input: 0.55, cached: 0.14, output: 2.19 },
  },
  anthropic: {
    "claude-sonnet-4": { input: 3.0, cached: 1.5, output: 15.0 },
    "claude-opus-4": { input: 15.0, cached: 7.5, output: 75.0 },
    "claude-haiku-4": { input: 0.25, cached: 0.125, output: 1.25 },
    "claude-sonnet-4-5": { input: 3.0, cached: 0.3, cacheWrite: 3.75, output: 15.0 },
    "claude-opus-4-5": { input: 15.0, cached: 1.5, cacheWrite: 18.75, output: 75.0 },
    "claude-opus-4-1": { input: 15.0, cached: 1.5, cacheWrite: 18.75, output: 75.0 },
    "claude-haiku-4-5": { input: 1.0, cached: 0.1, cacheWrite: 1.25, output: 5.0 },
    "claude-3-7-sonnet": { input: 3.0, cached: 0.3, output: 15.0 },
    "claude-3-5-sonnet": { input: 3.0, cached: 0.3, output: 15.0 },
    "claude-3-5-haiku": { input: 0.8, cached: 0.08, output: 4.0 },
  },
  openai: {
    "gpt-4.1": { input: 2.5, cached: 1.25, output: 10.0 },
    "gpt-4.1-mini": { input: 0.4, cached: 0.2, output: 1.6 },
    "gpt-4.1-nano": { input: 0.1, cached: 0.025, output: 0.4 },
    "gpt-4o": { input: 2.5, cached: 1.25, output: 10.0 },
    "gpt-4o-mini": { input: 0.15, cached: 0.075, output: 0.6 },
    o3: { input: 2.0, cached: 0.5, output: 8.0 },
    "o4-mini": { input: 1.1, cached: 0.275, output: 4.4 },
    "o3-mini": { input: 1.1, cached: 0.55, output: 4.4 },
  },
  openrouter: {
    "deepseek/deepseek-chat": { input: 0.14, cached: 0.07, output: 0.28 },
    "deepseek/deepseek-r1": { input: 0.55, cached: 0.14, output: 2.19 },
    "anthropic/claude-sonnet-4": { input: 3.0, cached: 1.5, output: 15.0 },
    "anthropic/claude-opus-4": { input: 15.0, cached: 7.5, output: 75.0 },
    "anthropic/claude-haiku-4": { input: 0.25, cached: 0.125, output: 1.25 },
    "openai/gpt-4.1": { input: 2.5, cached: 1.25, output: 10.0 },
    "openai/gpt-4o": { input: 2.5, cached: 1.25, output: 10.0 },
    "openai/o3": { input: 2.0, cached: 0.5, output: 8.0 },
    "openai/o4-mini": { input: 1.1, cached: 0.275, output: 4.4 },
    "google/gemini-2.5-pro": { input: 1.25, cached: 0.3125, output: 10.0 },
    "google/gemini-2.5-flash": { input: 0.3, cached: 0.075, output: 2.5 },
  },
  gemini: {
    "gemini-2.5-pro": { input: 1.25, cached: 0.3125, output: 10.0 },
    "gemini-2.5-flash": { input: 0.3, cached: 0.075, output: 2.5 },
    "gemini-2.5-flash-lite": { input: 0.1, cached: 0.025, output: 0.4 },
    "gemini-2.0-flash": { input: 0.1, cached: 0.025, output: 0.4 },
    "gemini-3-pro": { input: 2.0, cached: 0.5, output: 12.0 },
    "gemini-3-flash": { input: 0.5, cached: 0.125, output: 3.0 },
  },
  groq: {
    "llama-3.3-70b-versatile": { input: 0.59, cached: 0.59, output: 0.79 },
    "llama-3.1-8b-instant": { input: 0.05, cached: 0.05, output: 0.08 },
    "qwen-qwq-32b": { input: 0.29, cached: 0.29, output: 0.39 },
  },
  ollama: {
    "qwen2.5-coder": { input: 0, cached: 0, output: 0 },
    "llama3.3": { input: 0, cached: 0, output: 0 },
    "qwen3-coder": { input: 0, cached: 0, output: 0 },
  },
};

const ZERO_COST_PROVIDERS = new Set(["ollama", "scripted"]);
const GENERIC_FALLBACK_PRICE: ModelPrice = { input: 0.14, cached: 0.07, output: 0.28 };
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isValidPriceNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/**
 * Strip context-window suffix annotations such as `[1m]`, `[200k]`, `[128k]`
 * from a model identifier (e.g., `hy4-flash[1m]` -> `hy4-flash`).
 */
export function normalizeModelName(model: string): string {
  return model.trim().replace(/(?:\s*\[\d+(?:\.\d+)?[kKmM]\])+$/, "").trim();
}

function findModelPrice(
  models: Record<string, ModelPrice> | undefined,
  candidates: string[],
): ModelPrice | undefined {
  if (!models) return undefined;
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (Object.hasOwn(models, candidate)) {
      return models[candidate];
    }
  }
  const lowerCandidates = new Set(candidates.filter(Boolean).map((c) => c.toLowerCase()));
  for (const [key, price] of Object.entries(models)) {
    if (lowerCandidates.has(key.toLowerCase())) {
      return price;
    }
  }
  return undefined;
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
      if (UNSAFE_KEYS.has(provider)) continue;
      if (!models || typeof models !== "object" || Array.isArray(models)) continue;
      if (!Object.hasOwn(next, provider)) next[provider] = {};
      for (const [model, rawPrice] of Object.entries(models as Record<string, unknown>)) {
        if (UNSAFE_KEYS.has(model)) continue;
        if (!rawPrice || typeof rawPrice !== "object" || Array.isArray(rawPrice)) continue;
        const price = rawPrice as Record<string, unknown>;
        const existing = next[provider]![model];
        const input = isValidPriceNum(price.input) ? price.input : (existing?.input ?? 0);
        const cached = isValidPriceNum(price.cached)
          ? price.cached
          : (existing?.cached ?? input);
        const cacheWrite = isValidPriceNum(price.cacheWrite)
          ? price.cacheWrite
          : existing?.cacheWrite;
        const output = isValidPriceNum(price.output) ? price.output : (existing?.output ?? 0);
        next[provider]![model] = {
          input,
          cached,
          ...(cacheWrite !== undefined ? { cacheWrite } : {}),
          output,
        };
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
 * - Returns zero cost for local/mock providers ("ollama", "scripted").
 * - Strips context-window suffixes like `[1m]` / `[200k]` / `[128k]`.
 * - Checks `table[provider]` first, then searches any other non-local provider
 *   in `table` (so proxied models like `hy4-flash` via `--provider=deepseek`
 *   still resolve to their real pricing), plus `vendor/model` prefixes.
 * - Falls back to `{ input: 0.14, cached: 0.07, output: 0.28 }`.
 */
export function lookupPrice(table: PriceTable, provider: string, model: string): ModelPrice {
  const providerTrimmed = provider.trim();
  const providerLower = providerTrimmed.toLowerCase();
  if (ZERO_COST_PROVIDERS.has(providerLower)) {
    return { input: 0, cached: 0, output: 0 };
  }

  const rawModel = model.trim();
  const normalized = normalizeModelName(rawModel);
  const candidates = rawModel !== normalized ? [rawModel, normalized] : [normalized];

  // 1. Exact provider match
  const providerBucket = Object.hasOwn(table, providerTrimmed)
    ? table[providerTrimmed]
    : Object.hasOwn(table, providerLower)
      ? table[providerLower]
      : undefined;
  const direct = findModelPrice(providerBucket, candidates);
  if (direct) return { ...direct };

  // 2. Cross-provider match (excluding local zero-cost providers)
  for (const [entryProvider, models] of Object.entries(table)) {
    if (ZERO_COST_PROVIDERS.has(entryProvider.toLowerCase())) continue;
    const match = findModelPrice(models, candidates);
    if (match) return { ...match };
  }

  // 3. Vendor-prefixed model name (e.g. OpenRouter "openai/gpt-4.1-mini")
  const slashIdx = normalized.indexOf("/");
  if (slashIdx > 0 && slashIdx < normalized.length - 1) {
    const vendor = normalized.slice(0, slashIdx).toLowerCase();
    const bareModel = normalized.slice(slashIdx + 1);
    if (!ZERO_COST_PROVIDERS.has(vendor)) {
      const vendorBucket = Object.hasOwn(table, vendor) ? table[vendor] : undefined;
      const vendorMatch = findModelPrice(vendorBucket, [bareModel]);
      if (vendorMatch) return { ...vendorMatch };

      for (const [entryProvider, models] of Object.entries(table)) {
        if (ZERO_COST_PROVIDERS.has(entryProvider.toLowerCase())) continue;
        const match = findModelPrice(models, [bareModel]);
        if (match) return { ...match };
      }
    }
  }

  return { ...GENERIC_FALLBACK_PRICE };
}
