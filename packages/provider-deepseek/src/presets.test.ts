import { describe, it, expect, vi } from "vitest";
import {
  PROVIDER_PRESETS,
  VALID_PROVIDER_PRESETS,
  isProviderPresetName,
  resolvePresetConfig,
  createProviderFromPreset,
} from "./presets.js";
import { AnthropicProvider } from "./anthropic-provider.js";
import { OpenAICompatibleProvider } from "./openai-compatible-provider.js";

describe("provider presets", () => {
  it("lists all 10 supported presets with protocol metadata", () => {
    expect(VALID_PROVIDER_PRESETS).toEqual([
      "deepseek",
      "openai",
      "openrouter",
      "ollama",
      "groq",
      "gemini",
      "cloudbase",
      "anthropic",
      "cloudbase-anthropic",
      "custom",
    ]);
    expect(isProviderPresetName("openrouter")).toBe(true);
    expect(isProviderPresetName("gemini")).toBe(true);
    expect(isProviderPresetName("cloudbase")).toBe(true);
    expect(isProviderPresetName("anthropic")).toBe(true);
    expect(isProviderPresetName("cloudbase-anthropic")).toBe(true);
    expect(isProviderPresetName("custom")).toBe(true);
    expect(isProviderPresetName("unknown")).toBe(false);
    expect(PROVIDER_PRESETS.openrouter.defaultHeaders?.["X-Title"]).toBe("Helm");
    expect(PROVIDER_PRESETS.deepseek.protocol).toBe("openai");
    expect(PROVIDER_PRESETS.gemini.protocol).toBe("openai");
    expect(PROVIDER_PRESETS.cloudbase.protocol).toBe("openai");
    expect(PROVIDER_PRESETS.anthropic.protocol).toBe("anthropic");
    expect(PROVIDER_PRESETS.anthropic.authStyle).toBe("x-api-key");
    expect(PROVIDER_PRESETS["cloudbase-anthropic"].protocol).toBe("anthropic");
    expect(PROVIDER_PRESETS["cloudbase-anthropic"].authStyle).toBe("bearer");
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

  it("resolves anthropic preset with ANTHROPIC_API_KEY and model normalization", () => {
    expect(() => resolvePresetConfig("anthropic", { env: {} })).toThrow(/ANTHROPIC_API_KEY/);

    const resolved = resolvePresetConfig("anthropic", {
      env: { ANTHROPIC_API_KEY: "sk-ant-test" },
      model: "claude-sonnet-4[1m]",
      maxTokens: 16384,
    });
    expect(resolved.preset.protocol).toBe("anthropic");
    expect(resolved.preset.authStyle).toBe("x-api-key");
    expect(resolved.baseURL).toBe("https://api.anthropic.com");
    expect(resolved.apiKey).toBe("sk-ant-test");
    expect(resolved.model).toBe("claude-sonnet-4");
    expect(resolved.rawModel).toBe("claude-sonnet-4[1m]");
    expect(resolved.contextWindowHint).toBe(1_000_000);
    expect(resolved.maxTokens).toBe(16384);
  });

  it("resolves cloudbase and cloudbase-anthropic presets via overrides.baseURL, CLOUDBASE_BASE_URL, or CLOUDBASE_ENV_ID", () => {
    for (const presetName of ["cloudbase", "cloudbase-anthropic"] as const) {
      // Missing API key
      expect(() =>
        resolvePresetConfig(presetName, { env: { CLOUDBASE_ENV_ID: "env-123" } }),
      ).toThrow(/CLOUDBASE_API_KEY/);

      // Missing baseURL / env id
      expect(() =>
        resolvePresetConfig(presetName, { env: { CLOUDBASE_API_KEY: "cb-key" } }),
      ).toThrow(/CLOUDBASE_BASE_URL.*CLOUDBASE_ENV_ID/);

      // Resolved from CLOUDBASE_ENV_ID
      const fromEnvId = resolvePresetConfig(presetName, {
        env: { CLOUDBASE_API_KEY: "cb-key", CLOUDBASE_ENV_ID: "my-env-123" },
      });
      expect(fromEnvId.baseURL).toBe(
        "https://my-env-123.api.tcloudbasegateway.com/v1/ai/cloudbase",
      );
      expect(fromEnvId.model).toBe("hy4-flash");
      expect(fromEnvId.apiKey).toBe("cb-key");

      // CLOUDBASE_BASE_URL takes precedence over CLOUDBASE_ENV_ID
      const fromBaseEnv = resolvePresetConfig(presetName, {
        env: {
          CLOUDBASE_API_KEY: "cb-key",
          CLOUDBASE_ENV_ID: "ignored-id",
          CLOUDBASE_BASE_URL: "https://custom.cb.example/v1",
        },
      });
      expect(fromBaseEnv.baseURL).toBe("https://custom.cb.example/v1");

      // Explicit override takes precedence over env + normalizes model suffix
      const fromOverride = resolvePresetConfig(presetName, {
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
    }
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

  it("creates OpenAICompatibleProvider for openai protocol presets and AnthropicProvider for anthropic protocol presets", async () => {
    const provider = createProviderFromPreset("ollama", { env: {}, maxTokens: 8192 });
    expect(provider).toBeInstanceOf(OpenAICompatibleProvider);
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
    expect(cbProvider).toBeInstanceOf(OpenAICompatibleProvider);
    expect(cbProvider.getModel()).toBe("hy4-flash");
    expect(cbProvider.getRawModel()).toBe("hy4-flash[1m]");
    expect(cbProvider.getContextWindowHint()).toBe(1_000_000);
    expect(cbProvider.getMaxTokens()).toBe(24576);

    const seenCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      seenCalls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    const anthropicProvider = createProviderFromPreset("anthropic", {
      env: { ANTHROPIC_API_KEY: "sk-ant-live" },
      model: "claude-sonnet-4[1m]",
      maxTokens: 12000,
      fetchFn: mockFetch,
    });
    expect(anthropicProvider).toBeInstanceOf(AnthropicProvider);
    expect(anthropicProvider.getModel()).toBe("claude-sonnet-4");
    expect(anthropicProvider.getRawModel()).toBe("claude-sonnet-4[1m]");
    expect(anthropicProvider.getContextWindowHint()).toBe(1_000_000);
    expect(anthropicProvider.getMaxTokens()).toBe(12000);
    await anthropicProvider.send([{ role: "user", content: "hi" }]);
    expect(seenCalls[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(seenCalls[0]?.headers["x-api-key"]).toBe("sk-ant-live");

    const cbAnthropicProvider = createProviderFromPreset("cloudbase-anthropic", {
      env: { CLOUDBASE_API_KEY: "cb-token", CLOUDBASE_ENV_ID: "env-42" },
      model: "hy4-flash[1m]",
      fetchFn: mockFetch,
    });
    expect(cbAnthropicProvider).toBeInstanceOf(AnthropicProvider);
    expect(cbAnthropicProvider.getModel()).toBe("hy4-flash");
    expect(cbAnthropicProvider.getRawModel()).toBe("hy4-flash[1m]");
    expect(cbAnthropicProvider.getContextWindowHint()).toBe(1_000_000);
    await cbAnthropicProvider.send([{ role: "user", content: "hi" }]);
    expect(seenCalls[1]?.url).toBe(
      "https://env-42.api.tcloudbasegateway.com/v1/ai/cloudbase/v1/messages",
    );
    expect(seenCalls[1]?.headers["Authorization"]).toBe("Bearer cb-token");
    expect(seenCalls[1]?.headers["x-api-key"]).toBeUndefined();
  });

  it("forwards promptCaching and responseFormat through createProviderFromPreset via ConfigurableProvider", () => {
    const schemaFmt = {
      type: "json_schema" as const,
      name: "result",
      schema: { type: "object", properties: { ok: { type: "boolean" } } },
      strict: true,
    };

    const ant = createProviderFromPreset("anthropic", {
      env: { ANTHROPIC_API_KEY: "sk-ant-1" },
      promptCaching: true,
      responseFormat: schemaFmt,
    });
    expect(ant.getPromptCaching?.()).toBe(true);
    expect(ant.getResponseFormat?.()).toEqual(schemaFmt);
    ant.setPromptCaching?.(false);
    expect(ant.getPromptCaching?.()).toBe(false);
    ant.setResponseFormat?.({ type: "json_object" });
    expect(ant.getResponseFormat?.()).toEqual({ type: "json_object" });

    const oai = createProviderFromPreset("openai", {
      env: { OPENAI_API_KEY: "sk-oai-1" },
      responseFormat: { type: "json_object" },
    });
    expect(oai.getResponseFormat?.()).toEqual({ type: "json_object" });
    oai.setResponseFormat?.(undefined);
    expect(oai.getResponseFormat?.()).toBeUndefined();
  });

  it("supports the Google gemini preset with GEMINI_API_KEY / GOOGLE_API_KEY fallback, env overrides, and [1m] normalization", () => {
    expect(isProviderPresetName("gemini")).toBe(true);
    expect(PROVIDER_PRESETS.gemini).toMatchObject({
      name: "gemini",
      protocol: "openai",
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
      defaultModel: "gemini-2.5-flash",
      apiKeyEnv: "GEMINI_API_KEY",
      requiresApiKey: true,
    });

    // Missing key throws helpful error mentioning both env vars
    expect(() => resolvePresetConfig("gemini", { env: {} })).toThrow(/GEMINI_API_KEY.*GOOGLE_API_KEY/);

    // GOOGLE_API_KEY fallback + default baseURL/model
    const viaGoogleKey = resolvePresetConfig("gemini", {
      env: { GOOGLE_API_KEY: "AIza-google-fallback" },
    });
    expect(viaGoogleKey.apiKey).toBe("AIza-google-fallback");
    expect(viaGoogleKey.baseURL).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    expect(viaGoogleKey.model).toBe("gemini-2.5-flash");

    // GEMINI_API_KEY overrides GOOGLE_API_KEY + GEMINI_BASE_URL / GEMINI_MODEL env overrides
    const viaGeminiEnv = resolvePresetConfig("gemini", {
      env: {
        GEMINI_API_KEY: "AIza-primary",
        GOOGLE_API_KEY: "AIza-fallback",
        GEMINI_BASE_URL: "https://proxy.example.com/gemini/v1beta/openai",
        GEMINI_MODEL: "gemini-2.5-pro[1m]",
      },
    });
    expect(viaGeminiEnv.apiKey).toBe("AIza-primary");
    expect(viaGeminiEnv.baseURL).toBe("https://proxy.example.com/gemini/v1beta/openai");
    expect(viaGeminiEnv.model).toBe("gemini-2.5-pro");
    expect(viaGeminiEnv.rawModel).toBe("gemini-2.5-pro[1m]");
    expect(viaGeminiEnv.contextWindowHint).toBe(1_000_000);

    // createProviderFromPreset constructs OpenAICompatibleProvider cleanly
    const provider = createProviderFromPreset("gemini", {
      env: { GEMINI_API_KEY: "AIza-live" },
      model: "gemini-2.5-pro[1m]",
    });
    expect(provider).toBeInstanceOf(OpenAICompatibleProvider);
    expect(provider.getModel()).toBe("gemini-2.5-pro");
    expect(provider.getRawModel()).toBe("gemini-2.5-pro[1m]");
    expect(provider.getContextWindowHint()).toBe(1_000_000);
  });
});
