import type { Provider, StreamingBus } from "@helm/core";
import type { ResponseFormatOption } from "./json-schema.js";
import {
  OpenAICompatibleProvider,
  normalizeModelId,
  type OpenAICompatibleProviderOptions,
} from "./openai-compatible-provider.js";
import {
  AnthropicProvider,
  type AnthropicAuthStyle,
  type AnthropicProviderOptions,
} from "./anthropic-provider.js";

export type ProviderProtocol = "openai" | "anthropic";

export interface ConfigurableProvider extends Provider {
  getModel(): string;
  setModel(model: string): void;
  getRawModel(): string;
  getContextWindowHint(): number | undefined;
  getMaxTokens(): number;
  setMaxTokens(maxTokens: number): void;
  setStreamingBus(bus: StreamingBus | undefined): void;
  getResponseFormat?(): ResponseFormatOption | undefined;
  setResponseFormat?(format: ResponseFormatOption | undefined): void;
  getPromptCaching?(): boolean;
  setPromptCaching?(enabled: boolean): void;
}

export type ProviderPresetName =
  | "deepseek"
  | "openai"
  | "openrouter"
  | "ollama"
  | "groq"
  | "gemini"
  | "cloudbase"
  | "anthropic"
  | "cloudbase-anthropic"
  | "custom";

export interface ProviderPreset {
  name: ProviderPresetName;
  protocol: ProviderProtocol;
  authStyle?: AnthropicAuthStyle;
  baseURL: string;
  defaultModel: string;
  apiKeyEnv: string;
  requiresApiKey: boolean;
  defaultHeaders?: Record<string, string>;
}

export const PROVIDER_PRESETS: Record<ProviderPresetName, ProviderPreset> = {
  deepseek: {
    name: "deepseek",
    protocol: "openai",
    baseURL: "https://api.deepseek.com",
    defaultModel: "deepseek-v4-flash",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    requiresApiKey: true,
  },
  openai: {
    name: "openai",
    protocol: "openai",
    baseURL: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1-mini",
    apiKeyEnv: "OPENAI_API_KEY",
    requiresApiKey: true,
  },
  openrouter: {
    name: "openrouter",
    protocol: "openai",
    baseURL: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-sonnet-4",
    apiKeyEnv: "OPENROUTER_API_KEY",
    requiresApiKey: true,
    defaultHeaders: {
      "HTTP-Referer": "https://github.com/hupp1203-cmd/helm",
      "X-Title": "Helm",
    },
  },
  ollama: {
    name: "ollama",
    protocol: "openai",
    baseURL: "http://localhost:11434/v1",
    defaultModel: "qwen2.5-coder",
    apiKeyEnv: "OLLAMA_API_KEY",
    requiresApiKey: false,
  },
  groq: {
    name: "groq",
    protocol: "openai",
    baseURL: "https://api.groq.com/openai/v1",
    defaultModel: "llama-3.3-70b-versatile",
    apiKeyEnv: "GROQ_API_KEY",
    requiresApiKey: true,
  },
  gemini: {
    name: "gemini",
    protocol: "openai",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-2.5-flash",
    apiKeyEnv: "GEMINI_API_KEY",
    requiresApiKey: true,
  },
  cloudbase: {
    name: "cloudbase",
    protocol: "openai",
    baseURL: "",
    defaultModel: "hy4-flash",
    apiKeyEnv: "CLOUDBASE_API_KEY",
    requiresApiKey: true,
  },
  anthropic: {
    name: "anthropic",
    protocol: "anthropic",
    authStyle: "x-api-key",
    baseURL: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-4",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    requiresApiKey: true,
  },
  "cloudbase-anthropic": {
    name: "cloudbase-anthropic",
    protocol: "anthropic",
    authStyle: "bearer",
    baseURL: "",
    defaultModel: "hy4-flash",
    apiKeyEnv: "CLOUDBASE_API_KEY",
    requiresApiKey: true,
  },
  custom: {
    name: "custom",
    protocol: "openai",
    baseURL: "",
    defaultModel: "gpt-4.1-mini",
    apiKeyEnv: "HELM_API_KEY",
    requiresApiKey: false,
  },
};

export const VALID_PROVIDER_PRESETS: readonly ProviderPresetName[] = [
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
];

export function isProviderPresetName(value: string): value is ProviderPresetName {
  return (VALID_PROVIDER_PRESETS as readonly string[]).includes(value);
}

export interface PresetOverrides {
  apiKey?: string;
  model?: string;
  baseURL?: string;
  maxTokens?: number;
  defaultHeaders?: Record<string, string>;
  env?: Record<string, string | undefined>;
}

export interface ResolvedPresetConfig {
  preset: ProviderPreset;
  apiKey: string;
  model: string;
  rawModel?: string;
  contextWindowHint?: number;
  maxTokens?: number;
  baseURL: string;
  defaultHeaders?: Record<string, string>;
}

export function resolvePresetConfig(
  presetName: ProviderPresetName,
  overrides: PresetOverrides = {},
): ResolvedPresetConfig {
  const preset = PROVIDER_PRESETS[presetName];
  if (!preset) {
    throw new Error(`Unknown provider preset: "${String(presetName)}"`);
  }
  const env = overrides.env ?? process.env;

  let rawKey: string | undefined;
  if (presetName === "custom") {
    rawKey =
      overrides.apiKey?.trim() ||
      env.HELM_API_KEY?.trim() ||
      env.OPENAI_API_KEY?.trim() ||
      undefined;
  } else if (presetName === "gemini") {
    rawKey =
      overrides.apiKey?.trim() ||
      env.GEMINI_API_KEY?.trim() ||
      env.GOOGLE_API_KEY?.trim() ||
      undefined;
  } else {
    rawKey = overrides.apiKey?.trim() || env[preset.apiKeyEnv]?.trim() || undefined;
  }

  if (preset.requiresApiKey && !rawKey) {
    const keyHint =
      presetName === "gemini" ? "GEMINI_API_KEY (or GOOGLE_API_KEY)" : preset.apiKeyEnv;
    throw new Error(
      `Provider "${preset.name}" requires ${keyHint} env var or --api-key flag.`,
    );
  }
  const apiKey = rawKey || (presetName === "custom" ? "custom" : "ollama");

  let baseURL: string;
  if (presetName === "cloudbase" || presetName === "cloudbase-anthropic") {
    const envId = env.CLOUDBASE_ENV_ID?.trim();
    baseURL =
      overrides.baseURL?.trim() ||
      env.CLOUDBASE_BASE_URL?.trim() ||
      (envId ? `https://${envId}.api.tcloudbasegateway.com/v1/ai/cloudbase` : "");
    if (!baseURL) {
      throw new Error(
        `Provider "${preset.name}" requires a base URL. Pass --base-url, or set CLOUDBASE_BASE_URL or CLOUDBASE_ENV_ID.`,
      );
    }
  } else if (presetName === "custom") {
    baseURL =
      overrides.baseURL?.trim() ||
      env.HELM_BASE_URL?.trim() ||
      env.OPENAI_BASE_URL?.trim() ||
      "";
    if (!baseURL) {
      throw new Error(
        'Provider "custom" requires a base URL. Pass --base-url, or set HELM_BASE_URL or OPENAI_BASE_URL.',
      );
    }
  } else if (presetName === "gemini") {
    baseURL = overrides.baseURL?.trim() || env.GEMINI_BASE_URL?.trim() || preset.baseURL;
  } else {
    baseURL = overrides.baseURL?.trim() || preset.baseURL;
  }

  const rawModelInput =
    overrides.model?.trim() ||
    (presetName === "gemini" ? env.GEMINI_MODEL?.trim() : undefined) ||
    preset.defaultModel;
  const normalized = normalizeModelId(rawModelInput);
  const model = normalized.apiModel || preset.defaultModel;

  if (overrides.maxTokens !== undefined) {
    if (
      !Number.isFinite(overrides.maxTokens) ||
      !Number.isInteger(overrides.maxTokens) ||
      overrides.maxTokens <= 0
    ) {
      throw new Error("maxTokens must be a positive finite integer");
    }
  }

  const defaultHeaders =
    preset.defaultHeaders || overrides.defaultHeaders
      ? { ...(preset.defaultHeaders ?? {}), ...(overrides.defaultHeaders ?? {}) }
      : undefined;

  return {
    preset,
    apiKey,
    model,
    rawModel: normalized.rawModel,
    ...(normalized.contextWindowHint !== undefined
      ? { contextWindowHint: normalized.contextWindowHint }
      : {}),
    ...(overrides.maxTokens !== undefined ? { maxTokens: overrides.maxTokens } : {}),
    baseURL,
    ...(defaultHeaders ? { defaultHeaders } : {}),
  };
}

export type CreateProviderOptions = PresetOverrides &
  Omit<
    OpenAICompatibleProviderOptions,
    "apiKey" | "model" | "baseURL" | "defaultHeaders" | "maxTokens"
  > &
  Omit<
    AnthropicProviderOptions,
    "apiKey" | "model" | "baseURL" | "defaultHeaders" | "maxTokens"
  >;

export function createProviderFromPreset(
  presetName: ProviderPresetName,
  opts: CreateProviderOptions = {},
): ConfigurableProvider {
  const {
    apiKey,
    model,
    baseURL,
    maxTokens,
    defaultHeaders,
    env,
    // Shared options
    temperature,
    timeout,
    responseFormat,
    onText,
    streamingBus,
    // OpenAI-only options
    maxRetries,
    includeUsage,
    stream,
    reasoningEffort,
    // Anthropic-only options
    anthropicVersion,
    authStyle,
    promptCaching,
    thinkingBudgetTokens,
    fetchFn,
  } = opts;

  const resolved = resolvePresetConfig(presetName, {
    apiKey,
    model,
    baseURL,
    maxTokens,
    defaultHeaders,
    env,
  });

  if (resolved.preset.protocol === "anthropic") {
    return new AnthropicProvider({
      apiKey: resolved.apiKey,
      model: resolved.rawModel ?? resolved.model,
      baseURL: resolved.baseURL,
      ...(resolved.maxTokens !== undefined ? { maxTokens: resolved.maxTokens } : {}),
      ...(resolved.defaultHeaders ? { defaultHeaders: resolved.defaultHeaders } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
      ...(responseFormat !== undefined ? { responseFormat } : {}),
      ...(onText ? { onText } : {}),
      ...(streamingBus ? { streamingBus } : {}),
      ...(anthropicVersion !== undefined ? { anthropicVersion } : {}),
      authStyle: authStyle ?? resolved.preset.authStyle ?? "auto",
      ...(promptCaching !== undefined ? { promptCaching } : {}),
      ...(thinkingBudgetTokens !== undefined ? { thinkingBudgetTokens } : {}),
      ...(fetchFn ? { fetchFn } : {}),
    });
  }

  return new OpenAICompatibleProvider({
    apiKey: resolved.apiKey,
    model: resolved.rawModel ?? resolved.model,
    baseURL: resolved.baseURL,
    ...(resolved.maxTokens !== undefined ? { maxTokens: resolved.maxTokens } : {}),
    ...(resolved.defaultHeaders ? { defaultHeaders: resolved.defaultHeaders } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(responseFormat !== undefined ? { responseFormat } : {}),
    ...(onText ? { onText } : {}),
    ...(streamingBus ? { streamingBus } : {}),
    ...(maxRetries !== undefined ? { maxRetries } : {}),
    ...(includeUsage !== undefined ? { includeUsage } : {}),
    ...(stream !== undefined ? { stream } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  });
}
