// packages/usage/src/prices.test.ts

import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadPriceTable, lookupPrice, normalizeModelName, DEFAULT_PRICES } from "./prices.js";

describe("normalizeModelName", () => {
  it("strips context-window suffixes like [1m], [200k], [128k]", () => {
    expect(normalizeModelName("hy4-flash[1m]")).toBe("hy4-flash");
    expect(normalizeModelName("claude-sonnet-4[200k]")).toBe("claude-sonnet-4");
    expect(normalizeModelName("gpt-4o[128K]")).toBe("gpt-4o");
    expect(normalizeModelName("hy4 [1.5M]")).toBe("hy4");
    expect(normalizeModelName("deepseek-chat")).toBe("deepseek-chat");
  });
});

describe("loadPriceTable", () => {
  it("returns default prices when no custom file", () => {
    const table = loadPriceTable("/nonexistent/path.json");
    expect(table.deepseek?.["deepseek-chat"]).toBeDefined();
    expect(table.anthropic?.["claude-sonnet-4"]).toBeDefined();
    expect(table.openai?.["gpt-4.1"]).toBeDefined();
    expect(table.cloudbase?.["hy4-flash"]).toBeDefined();
    expect(table.openrouter?.["openai/o3"]).toBeDefined();
  });

  it("has correct default values across providers", () => {
    expect(DEFAULT_PRICES.deepseek?.["deepseek-chat"]?.input).toBe(0.14);
    expect(DEFAULT_PRICES.anthropic?.["claude-sonnet-4"]?.output).toBe(15.0);
    expect(DEFAULT_PRICES.cloudbase?.["hy4-flash"]).toEqual({ input: 0.07, cached: 0.003, output: 0.28 });
    expect(DEFAULT_PRICES.cloudbase?.hy4).toEqual({ input: 0.85, cached: 0.04, output: 2.5 });
    expect(DEFAULT_PRICES.cloudbase?.hy3).toEqual({ input: 0.4, cached: 0.04, output: 1.6 });
    expect(DEFAULT_PRICES.openai?.o3).toEqual({ input: 2.0, cached: 0.5, output: 8.0 });
    expect(DEFAULT_PRICES.openai?.["o4-mini"]).toEqual({ input: 1.1, cached: 0.275, output: 4.4 });
  });

  it("merges custom price overrides atomically and ignores prototype pollution keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-prices-test-"));
    const customPath = join(dir, "prices.json");
    try {
      writeFileSync(
        customPath,
        JSON.stringify({
          cloudbase: { "hy4-flash": { input: 0.05, cached: 0.002, output: 0.2 } },
          custom: { "my-model": { input: 1.0, output: 2.0 } },
          __proto__: { polluted: { input: 99, cached: 99, output: 99 } },
        }),
        "utf-8",
      );
      const table = loadPriceTable(customPath);
      expect(table.cloudbase?.["hy4-flash"]).toEqual({ input: 0.05, cached: 0.002, output: 0.2 });
      expect(table.cloudbase?.hy4).toEqual({ input: 0.85, cached: 0.04, output: 2.5 });
      expect(table.custom?.["my-model"]).toEqual({ input: 1.0, cached: 1.0, output: 2.0 });
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("lookupPrice", () => {
  it("finds known model", () => {
    const price = lookupPrice(DEFAULT_PRICES, "deepseek", "deepseek-chat");
    expect(price.input).toBe(0.14);
    expect(price.cached).toBe(0.07);
    expect(price.output).toBe(0.28);
  });

  it("strips context-window suffixes like [1m], [200k], [128k] during lookup", () => {
    expect(lookupPrice(DEFAULT_PRICES, "cloudbase", "hy4-flash[1m]")).toEqual({
      input: 0.07,
      cached: 0.003,
      output: 0.28,
    });
    expect(lookupPrice(DEFAULT_PRICES, "anthropic", "claude-sonnet-4[200k]")).toEqual({
      input: 3.0,
      cached: 1.5,
      output: 15.0,
    });
    expect(lookupPrice(DEFAULT_PRICES, "openai", "o4-mini[128k]")).toEqual({
      input: 1.1,
      cached: 0.275,
      output: 4.4,
    });
  });

  it("falls back to cross-provider lookup when model is served through another provider", () => {
    // e.g. --provider=deepseek --base-url=... --model=hy4-flash[1m]
    expect(lookupPrice(DEFAULT_PRICES, "deepseek", "hy4-flash")).toEqual({
      input: 0.07,
      cached: 0.003,
      output: 0.28,
    });
    expect(lookupPrice(DEFAULT_PRICES, "deepseek", "hy4-flash[1m]")).toEqual({
      input: 0.07,
      cached: 0.003,
      output: 0.28,
    });
    expect(lookupPrice(DEFAULT_PRICES, "custom-proxy", "o3")).toEqual({
      input: 2.0,
      cached: 0.5,
      output: 8.0,
    });
  });

  it("prefers exact provider match over cross-provider match", () => {
    const customTable = {
      ...structuredClone(DEFAULT_PRICES),
      deepseek: {
        ...DEFAULT_PRICES.deepseek,
        "hy4-flash": { input: 0.99, cached: 0.11, output: 1.99 },
      },
    };
    expect(lookupPrice(customTable, "deepseek", "hy4-flash")).toEqual({
      input: 0.99,
      cached: 0.11,
      output: 1.99,
    });
  });

  it("resolves vendor/model OpenRouter-style names even when not explicitly listed under openrouter", () => {
    expect(lookupPrice(DEFAULT_PRICES, "openrouter", "openai/o3")).toEqual({
      input: 2.0,
      cached: 0.5,
      output: 8.0,
    });
    expect(lookupPrice(DEFAULT_PRICES, "openrouter", "openai/gpt-4.1-mini")).toEqual({
      input: 0.4,
      cached: 0.2,
      output: 1.6,
    });
    expect(lookupPrice(DEFAULT_PRICES, "openrouter", "cloudbase/hy4-flash[1m]")).toEqual({
      input: 0.07,
      cached: 0.003,
      output: 0.28,
    });
  });

  it("does not leak zero-cost ollama entries into non-local cloud providers", () => {
    expect(lookupPrice(DEFAULT_PRICES, "custom-cloud", "qwen2.5-coder")).toEqual({
      input: 0.14,
      cached: 0.07,
      output: 0.28,
    });
  });

  it("returns fallback for unknown model", () => {
    const price = lookupPrice(DEFAULT_PRICES, "unknown", "unknown-model");
    expect(price).toEqual({ input: 0.14, cached: 0.07, output: 0.28 });
  });

  it("returns fallback for unknown provider", () => {
    const price = lookupPrice(DEFAULT_PRICES, "no-provider", "no-model");
    expect(price.input).toBe(0.14);
  });

  it("returns zero cost for ollama and scripted and includes groq defaults", () => {
    expect(lookupPrice(DEFAULT_PRICES, "ollama", "any-local-model")).toEqual({
      input: 0,
      cached: 0,
      output: 0,
    });
    expect(lookupPrice(DEFAULT_PRICES, "ollama", "hy4-flash")).toEqual({
      input: 0,
      cached: 0,
      output: 0,
    });
    expect(lookupPrice(DEFAULT_PRICES, "scripted", "scripted")).toEqual({
      input: 0,
      cached: 0,
      output: 0,
    });
    expect(lookupPrice(DEFAULT_PRICES, "groq", "llama-3.3-70b-versatile").input).toBe(0.59);
  });

  it("returns a fresh copy so mutating the result does not mutate table", () => {
    const p = lookupPrice(DEFAULT_PRICES, "cloudbase", "hy4-flash");
    p.input = 999;
    expect(DEFAULT_PRICES.cloudbase?.["hy4-flash"]?.input).toBe(0.07);
  });

  it("includes cloudbase-anthropic rates matching cloudbase (including hy4.1-flash)", () => {
    for (const model of ["hy4-flash", "hy4.1-flash", "hy4", "hy3"]) {
      expect(lookupPrice(DEFAULT_PRICES, "cloudbase-anthropic", model)).toEqual(
        lookupPrice(DEFAULT_PRICES, "cloudbase", model),
      );
    }
    expect(lookupPrice(DEFAULT_PRICES, "cloudbase-anthropic", "hy4.1-flash[1m]")).toEqual({
      input: 0.07,
      cached: 0.003,
      output: 0.28,
    });
  });

  it("includes latest Anthropic models (claude-sonnet-4-5, claude-opus-4-1, claude-haiku-4-5)", () => {
    expect(lookupPrice(DEFAULT_PRICES, "anthropic", "claude-sonnet-4-5")).toEqual({
      input: 3.0,
      cached: 0.3,
      cacheWrite: 3.75,
      output: 15.0,
    });
    expect(lookupPrice(DEFAULT_PRICES, "anthropic", "claude-opus-4-1")).toEqual({
      input: 15.0,
      cached: 1.5,
      cacheWrite: 18.75,
      output: 75.0,
    });
    expect(lookupPrice(DEFAULT_PRICES, "anthropic", "claude-haiku-4-5")).toEqual({
      input: 1.0,
      cached: 0.1,
      cacheWrite: 1.25,
      output: 5.0,
    });
  });

  it("merges custom cacheWrite price overrides in loadPriceTable", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-prices-cw-"));
    const customPath = join(dir, "prices.json");
    try {
      writeFileSync(
        customPath,
        JSON.stringify({
          anthropic: {
            "claude-custom": { input: 4.0, cached: 0.4, cacheWrite: 5.0, output: 20.0 },
          },
        }),
        "utf-8",
      );
      const table = loadPriceTable(customPath);
      expect(lookupPrice(table, "anthropic", "claude-custom")).toEqual({
        input: 4.0,
        cached: 0.4,
        cacheWrite: 5.0,
        output: 20.0,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("includes Google Gemini pricing and OpenRouter google/gemini-* models with [1m] suffix normalization", () => {
    expect(lookupPrice(DEFAULT_PRICES, "gemini", "gemini-2.5-pro")).toEqual({
      input: 1.25,
      cached: 0.3125,
      output: 10.0,
    });
    expect(lookupPrice(DEFAULT_PRICES, "gemini", "gemini-2.5-pro[1m]")).toEqual({
      input: 1.25,
      cached: 0.3125,
      output: 10.0,
    });
    expect(lookupPrice(DEFAULT_PRICES, "gemini", "gemini-2.5-flash[1m]")).toEqual({
      input: 0.3,
      cached: 0.075,
      output: 2.5,
    });
    expect(lookupPrice(DEFAULT_PRICES, "gemini", "gemini-2.5-flash-lite").output).toBe(0.4);
    expect(lookupPrice(DEFAULT_PRICES, "gemini", "gemini-2.0-flash").input).toBe(0.1);
    expect(lookupPrice(DEFAULT_PRICES, "gemini", "gemini-3-pro").input).toBe(2.0);
    expect(lookupPrice(DEFAULT_PRICES, "gemini", "gemini-3-flash").output).toBe(3.0);
    expect(lookupPrice(DEFAULT_PRICES, "openrouter", "google/gemini-2.5-pro")).toEqual({
      input: 1.25,
      cached: 0.3125,
      output: 10.0,
    });
    expect(lookupPrice(DEFAULT_PRICES, "openrouter", "google/gemini-2.5-flash")).toEqual({
      input: 0.3,
      cached: 0.075,
      output: 2.5,
    });
  });
});
