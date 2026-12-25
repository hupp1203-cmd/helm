import { describe, it, expect } from "vitest";
import {
  PROVIDER_PRESETS,
  VALID_PROVIDER_PRESETS,
  isProviderPresetName,
  resolvePresetConfig,
  createProviderFromPreset,
} from "./presets.js";

describe("provider presets", () => {
  it("lists all 5 supported presets", () => {
    expect(VALID_PROVIDER_PRESETS).toEqual(["deepseek", "openai", "openrouter", "ollama", "groq"]);
    expect(isProviderPresetName("openrouter")).toBe(true);
    expect(isProviderPresetName("unknown")).toBe(false);
    expect(PROVIDER_PRESETS.openrouter.defaultHeaders?.["X-Title"]).toBe("Helm");
  });

  it("allows ollama without an API key and requires keys for hosted presets", () => {
    const ollama = resolvePresetConfig("ollama", { env: {} });
    expect(ollama.baseURL).toBe("http://localhost:11434/v1");
    expect(ollama.model).toBe("qwen2.5-coder");
    expect(ollama.apiKey).toBeTruthy();

    expect(() => resolvePresetConfig("openai", { env: {} })).toThrow(/OPENAI_API_KEY/);
    const openai = resolvePresetConfig("openai", {
      env: { OPENAI_API_KEY: "test-key" },
      model: "gpt-4o",
    });
    expect(openai.model).toBe("gpt-4o");
    expect(openai.apiKey).toBe("test-key");
  });

  it("creates OpenAICompatibleProvider supporting live getModel/setModel", () => {
    const provider = createProviderFromPreset("ollama", { env: {} });
    expect(provider.getModel()).toBe("qwen2.5-coder");
    provider.setModel("deepseek-r1:7b");
    expect(provider.getModel()).toBe("deepseek-r1:7b");
    expect(() => provider.setModel("   ")).toThrow(/non-empty/);
  });
});
