import {
  OpenAICompatibleProvider,
  type OpenAICompatibleProviderOptions,
} from "./openai-compatible-provider.js";

export type ProviderPresetName = "deepseek" | "openai" | "openrouter" | "ollama" | "groq";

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
};

export const VALID_PROVIDER_PRESETS: readonly ProviderPresetName[] = [
  "deepseek",
  "openai",
  "openrouter",
  "ollama",
  "groq",
];

export function isProviderPresetName(value: string): value is ProviderPresetName {
  return (VALID_PROVIDER_PRESETS as readonly string[]).includes(value);
}

export interface PresetOverrides {
  apiKey?: string;
  model?: string;
  baseURL?: string;
  defaultHeaders?: Record<string, string>;
  env?: Record<string, string | undefined>;
}

export interface ResolvedPresetConfig {
  preset: ProviderPreset;
  apiKey: string;
  model: string;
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
  const rawKey = overrides.apiKey ?? env[preset.apiKeyEnv];
  if (preset.requiresApiKey && !rawKey) {
    throw new Error(
      `Provider "${preset.name}" requires ${preset.apiKeyEnv} env var or --api-key flag.`,
    );
  }
  const apiKey = rawKey || "ollama";
  const model = overrides.model?.trim() || preset.defaultModel;
  const baseURL = overrides.baseURL?.trim() || preset.baseURL;
  const defaultHeaders =
    preset.defaultHeaders || overrides.defaultHeaders
      ? { ...(preset.defaultHeaders ?? {}), ...(overrides.defaultHeaders ?? {}) }
      : undefined;

  return {
    preset,
    apiKey,
    model,
    baseURL,
    ...(defaultHeaders ? { defaultHeaders } : {}),
  };
}

export function createProviderFromPreset(
  presetName: ProviderPresetName,
  opts: PresetOverrides & Omit<OpenAICompatibleProviderOptions, "apiKey" | "model" | "baseURL" | "defaultHeaders"> = {},
): OpenAICompatibleProvider {
  const { apiKey, model, baseURL, defaultHeaders, env, ...rest } = opts;
  const resolved = resolvePresetConfig(presetName, {
    apiKey,
    model,
    baseURL,
    defaultHeaders,
    env,
  });
  return new OpenAICompatibleProvider({
    ...rest,
    apiKey: resolved.apiKey,
    model: resolved.model,
    baseURL: resolved.baseURL,
    ...(resolved.defaultHeaders ? { defaultHeaders: resolved.defaultHeaders } : {}),
  });
}
