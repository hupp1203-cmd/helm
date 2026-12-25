import { describe, it, expect } from "vitest";
import {
  PROVIDER_PRESETS,
  VALID_PROVIDER_PRESETS,
  isProviderPresetName,
  resolvePresetConfig,
  createProviderFromPreset,
} from "./presets.js";

describe("provider presets", () => {
  it("lists all 7 supported presets", () => {
    expect(VALID_PROVIDER_PRESETS).toEqual([
      "deepseek",
      "openai",
      "openrouter",
      "ollama",
      "groq",
      "cloudbase",
      "custom",
    ]);
    expect(isProviderPresetName("openrouter")).toBe(true);
    expect(isProviderPresetName("cloudbase")).toBe(true);
    expect(isProviderPresetName("custom")).toBe(true);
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

  it("resolves cloudbase preset via overrides.baseURL, CLOUDBASE_BASE_URL, or CLOUDBASE_ENV_ID", () => {
    // Missing API key
    expect(() =>
      resolvePresetConfig("cloudbase", { env: { CLOUDBASE_ENV_ID: "env-123" } }),
    ).toThrow(/CLOUDBASE_API_KEY/);

    // Missing baseURL / env id
    expect(() =>
      resolvePresetConfig("cloudbase", { env: { CLOUDBASE_API_KEY: "cb-key" } }),
    ).toThrow(/CLOUDBASE_BASE_URL.*CLOUDBASE_ENV_ID/);

    // Resolved from CLOUDBASE_ENV_ID
    const fromEnvId = resolvePresetConfig("cloudbase", {
      env: { CLOUDBASE_API_KEY: "cb-key", CLOUDBASE_ENV_ID: "my-env-123" },
    });
    expect(fromEnvId.baseURL).toBe(
      "https://my-env-123.api.tcloudbasegateway.com/v1/ai/cloudbase",
    );
    expect(fromEnvId.model).toBe("hy4-flash");
    expect(fromEnvId.apiKey).toBe("cb-key");

    // CLOUDBASE_BASE_URL takes precedence over CLOUDBASE_ENV_ID
    const fromBaseEnv = resolvePresetConfig("cloudbase", {
      env: {
        CLOUDBASE_API_KEY: "cb-key",
        CLOUDBASE_ENV_ID: "ignored-id",
        CLOUDBASE_BASE_URL: "https://custom.cb.example/v1",
      },
    });
    expect(fromBaseEnv.baseURL).toBe("https://custom.cb.example/v1");

    // Explicit override takes precedence over env + normalizes model suffix
    const fromOverride = resolvePresetConfig("cloudbase", {
      env: {
        CLOUDBASE_API_KEY: "cb-key",
        CLOUDBASE_BASE_URL: "https://env.cb.example/v1",
      },
      baseURL: "https://override.cb.example/v1",
      model: "hy4-flash[1m]",
      maxTokens: 32768,
    });
    expect(fromOverride.baseURL).toBe("https://override.cb.example/v1");
    expect(fromOverride.model).toBe("hy4-flash");
    expect(fromOverride.rawModel).toBe("hy4-flash[1m]");
    expect(fromOverride.contextWindowHint).toBe(1_000_000);
    expect(fromOverride.maxTokens).toBe(32768);
  });

  it("resolves custom preset with strict baseURL requirement and flexible optional API key", () => {
    // Missing baseURL throws clear error (never silently defaults to api.openai.com)
    expect(() => resolvePresetConfig("custom", { env: {} })).toThrow(
      /HELM_BASE_URL.*OPENAI_BASE_URL/,
    );

    // Keyless local/proxy endpoint using HELM_BASE_URL
    const keyless = resolvePresetConfig("custom", {
      env: { HELM_BASE_URL: "http://127.0.0.1:8080/v1" },
    });
    expect(keyless.baseURL).toBe("http://127.0.0.1:8080/v1");
    expect(keyless.apiKey).toBe("custom");
    expect(keyless.model).toBe("gpt-4.1-mini");

    // Falls back to OPENAI_BASE_URL and OPENAI_API_KEY when HELM_* unset/blank
    const openaiFallback = resolvePresetConfig("custom", {
      env: {
        HELM_API_KEY: "",
        OPENAI_API_KEY: "sk-fallback",
        OPENAI_BASE_URL: "https://proxy.example.com/v1",
      },
      model: "claude-sonnet-4[200k]",
    });
    expect(openaiFallback.baseURL).toBe("https://proxy.example.com/v1");
    expect(openaiFallback.apiKey).toBe("sk-fallback");
    expect(openaiFallback.model).toBe("claude-sonnet-4");
    expect(openaiFallback.contextWindowHint).toBe(200_000);

    // HELM_API_KEY takes precedence over OPENAI_API_KEY
    const helmKey = resolvePresetConfig("custom", {
      env: {
        HELM_API_KEY: "helm-key",
        OPENAI_API_KEY: "openai-key",
        HELM_BASE_URL: "https://helm.example.com/v1",
      },
    });
    expect(helmKey.apiKey).toBe("helm-key");
  });

  it("creates OpenAICompatibleProvider supporting live getModel/setModel, maxTokens, and contextWindowHint", () => {
    const provider = createProviderFromPreset("ollama", { env: {}, maxTokens: 8192 });
    expect(provider.getModel()).toBe("qwen2.5-coder");
    expect(provider.getMaxTokens()).toBe(8192);
    provider.setModel("deepseek-r1:7b");
    expect(provider.getModel()).toBe("deepseek-r1:7b");
    expect(() => provider.setModel("   ")).toThrow(/non-empty/);

    const cbProvider = createProviderFromPreset("cloudbase", {
      env: { CLOUDBASE_API_KEY: "cb-key", CLOUDBASE_ENV_ID: "env1" },
      model: "hy4-flash[1m]",
      maxTokens: 24576,
    });
    expect(cbProvider.getModel()).toBe("hy4-flash");
    expect(cbProvider.getRawModel()).toBe("hy4-flash[1m]");
    expect(cbProvider.getContextWindowHint()).toBe(1_000_000);
    expect(cbProvider.getMaxTokens()).toBe(24576);
  });
});
