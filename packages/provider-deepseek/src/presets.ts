import {
  OpenAICompatibleProvider,
  normalizeModelId,
  type OpenAICompatibleProviderOptions,
} from "./openai-compatible-provider.js";

export type ProviderPresetName =
  | "deepseek"
  | "openai"
  | "openrouter"
  | "ollama"
  | "groq"
  | "cloudbase"
  | "custom";

export interface ProviderPreset {
  name: ProviderPresetName;
  baseURL: string;
  defaultModel: string;
  apiKeyEnv: string;
  requiresApiKey: boolean;
  defaultHeaders?: Record<string, string>;
}

export const PROVIDER_PRESETS: Record<ProviderPresetName, ProviderPreset> = {
  deepseek: {
    name: "deepseek",
    baseURL: "https://api.deepseek.com",
    defaultModel: "deepseek-v4-flash",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    requiresApiKey: true,
  },
  openai: {
    name: "openai",
    baseURL: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1-mini",
    apiKeyEnv: "OPENAI_API_KEY",
    requiresApiKey: true,
  },
  openrouter: {
    name: "openrouter",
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
    baseURL: "http://localhost:11434/v1",
    defaultModel: "qwen2.5-coder",
    apiKeyEnv: "OLLAMA_API_KEY",
    requiresApiKey: false,
  },
  groq: {
    name: "groq",
    baseURL: "https://api.groq.com/openai/v1",
    defaultModel: "llama-3.3-70b-versatile",
    apiKeyEnv: "GROQ_API_KEY",
    requiresApiKey: true,
  },
  cloudbase: {
    name: "cloudbase",
    baseURL: "",
    defaultModel: "hy4-flash",
    apiKeyEnv: "CLOUDBASE_API_KEY",
    requiresApiKey: true,
  },
  custom: {
    name: "custom",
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
  "cloudbase",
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
  } else {
    rawKey = overrides.apiKey?.trim() || env[preset.apiKeyEnv]?.trim() || undefined;
  }

  if (preset.requiresApiKey && !rawKey) {
    throw new Error(
      `Provider "${preset.name}" requires ${preset.apiKeyEnv} env var or --api-key flag.`,
    );
  }
  const apiKey = rawKey || (presetName === "custom" ? "custom" : "ollama");

  let baseURL: string;
  if (presetName === "cloudbase") {
    const envId = env.CLOUDBASE_ENV_ID?.trim();
    baseURL =
      overrides.baseURL?.trim() ||
      env.CLOUDBASE_BASE_URL?.trim() ||
      (envId ? `https://${envId}.api.tcloudbasegateway.com/v1/ai/cloudbase` : "");
    if (!baseURL) {
      throw new Error(
        'Provider "cloudbase" requires a base URL. Pass --base-url, or set CLOUDBASE_BASE_URL or CLOUDBASE_ENV_ID.',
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
  } else {
    baseURL = overrides.baseURL?.trim() || preset.baseURL;
  }

  const rawModelInput = overrides.model?.trim() || preset.defaultModel;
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

export function createProviderFromPreset(
  presetName: ProviderPresetName,
  opts: PresetOverrides & Omit<OpenAICompatibleProviderOptions, "apiKey" | "model" | "baseURL" | "defaultHeaders" | "maxTokens"> = {},
): OpenAICompatibleProvider {
  const { apiKey, model, baseURL, maxTokens, defaultHeaders, env, ...rest } = opts;
  const resolved = resolvePresetConfig(presetName, {
    apiKey,
    model,
    baseURL,
    maxTokens,
    defaultHeaders,
    env,
  });
  return new OpenAICompatibleProvider({
    ...rest,
    apiKey: resolved.apiKey,
    model: resolved.rawModel ?? resolved.model,
    baseURL: resolved.baseURL,
    ...(resolved.maxTokens !== undefined ? { maxTokens: resolved.maxTokens } : {}),
    ...(resolved.defaultHeaders ? { defaultHeaders: resolved.defaultHeaders } : {}),
  });
}
