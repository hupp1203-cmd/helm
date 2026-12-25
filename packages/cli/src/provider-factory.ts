import type { Provider, StreamingBus } from "@helm/core";
import {
  ScriptedProvider,
  FallbackProvider,
  CharTokenCounter,
  type TokenCounter,
} from "@helm/runtime";
import type { ConfigurableProvider, ResponseFormatOption } from "@helm/provider-deepseek";
import { loadScriptMessages } from "./cli-config.js";
import type {
  ModelInfo,
  PresetProviderKind,
  ReasoningEffort,
  ReplProviderKind,
} from "./repl-types.js";

export interface BuildProviderOptions {
  providerKind: ReplProviderKind;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  maxTokens?: number;
  promptCaching?: boolean;
  responseFormat?: ResponseFormatOption;
  reasoningEffort?: ReasoningEffort;
  stream?: boolean;
  fallbackProvider?: PresetProviderKind;
  fallbackModel?: string;
  scriptPath?: string;
  streamingBus?: StreamingBus;
  allowModuleFallback?: boolean;
}

export interface BuiltProvider {
  provider: Provider;
  providerName: string;
  model: string;
  rawModel?: string;
  contextWindowHint?: number;
  maxTokens?: number;
  baseUrl?: string;
  promptCaching?: boolean;
  onSwitchModel?: (model: string) => void;
  getModelInfo?: () => ModelInfo;
  getMaxTokens?: () => number | undefined;
  onSetMaxTokens?: (maxTokens: number) => void;
  getPromptCaching?: () => boolean | undefined;
}

export async function buildProvider(opts: BuildProviderOptions): Promise<BuiltProvider> {
  if (opts.providerKind === "scripted") {
    const messages = opts.scriptPath ? loadScriptMessages(opts.scriptPath) : [];
    const scripted = new ScriptedProvider(messages);
    return {
      provider: scripted,
      providerName: "scripted",
      model: opts.model ?? "scripted",
      rawModel: opts.model ?? "scripted",
      maxTokens: opts.maxTokens,
      baseUrl: opts.baseUrl,
    };
  }

  let mod: typeof import("@helm/provider-deepseek");
  try {
    mod = await import("@helm/provider-deepseek");
  } catch (err) {
    if (opts.allowModuleFallback) {
      console.error(
        `Failed to load @helm/provider-deepseek (${err instanceof Error ? err.message : String(err)}). Falling back to ScriptedProvider.`,
      );
      return {
        provider: new ScriptedProvider([]),
        providerName: "scripted (fallback)",
        model: opts.model ?? "scripted (fallback)",
        rawModel: opts.model ?? "scripted (fallback)",
        maxTokens: opts.maxTokens,
        baseUrl: opts.baseUrl,
      };
    }
    throw new Error(
      `Failed to load @helm/provider-deepseek: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const resolvedPrimary = mod.resolvePresetConfig(opts.providerKind, {
    apiKey: opts.apiKey,
    model: opts.model,
    baseURL: opts.baseUrl,
    maxTokens: opts.maxTokens,
  });

  const primary: ConfigurableProvider = mod.createProviderFromPreset(opts.providerKind, {
    apiKey: opts.apiKey,
    model: opts.model,
    baseURL: opts.baseUrl,
    maxTokens: opts.maxTokens,
    streamingBus: opts.streamingBus,
    ...(opts.promptCaching !== undefined ? { promptCaching: opts.promptCaching } : {}),
    ...(opts.responseFormat !== undefined ? { responseFormat: opts.responseFormat } : {}),
    ...(opts.stream !== undefined ? { stream: opts.stream } : {}),
    ...(opts.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {}),
  });
  const activeModel = primary.getModel();
  const getModelInfo = (): ModelInfo => ({
    model: primary.getModel(),
    rawModel: primary.getRawModel(),
    contextWindowHint: primary.getContextWindowHint(),
  });
  const getPromptCaching = (): boolean | undefined => primary.getPromptCaching?.();

  if (opts.fallbackProvider) {
    const fallback: ConfigurableProvider = mod.createProviderFromPreset(opts.fallbackProvider, {
      model: opts.fallbackModel,
      maxTokens: opts.maxTokens,
      streamingBus: opts.streamingBus,
      ...(opts.promptCaching !== undefined ? { promptCaching: opts.promptCaching } : {}),
      ...(opts.responseFormat !== undefined ? { responseFormat: opts.responseFormat } : {}),
      ...(opts.stream !== undefined ? { stream: opts.stream } : {}),
      ...(opts.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {}),
    });
    const wrapped = new FallbackProvider([primary, fallback]);
    return {
      provider: wrapped,
      providerName: `${activeModel} (fallback: ${opts.fallbackProvider}/${fallback.getModel()})`,
      model: activeModel,
      rawModel: primary.getRawModel(),
      contextWindowHint: primary.getContextWindowHint() ?? resolvedPrimary.contextWindowHint,
      maxTokens: primary.getMaxTokens(),
      baseUrl: resolvedPrimary.baseURL,
      promptCaching: getPromptCaching(),
      onSwitchModel: (nextModel: string) => primary.setModel(nextModel),
      getModelInfo,
      getMaxTokens: () => primary.getMaxTokens(),
      onSetMaxTokens: (n: number) => {
        primary.setMaxTokens(n);
        fallback.setMaxTokens(n);
      },
      getPromptCaching,
    };
  }

  return {
    provider: primary,
    providerName: activeModel,
    model: activeModel,
    rawModel: primary.getRawModel(),
    contextWindowHint: primary.getContextWindowHint() ?? resolvedPrimary.contextWindowHint,
    maxTokens: primary.getMaxTokens(),
    baseUrl: resolvedPrimary.baseURL,
    promptCaching: getPromptCaching(),
    onSwitchModel: (nextModel: string) => primary.setModel(nextModel),
    getModelInfo,
    getMaxTokens: () => primary.getMaxTokens(),
    onSetMaxTokens: (n: number) => primary.setMaxTokens(n),
    getPromptCaching,
  };
}

export async function createTokenCounter(
  providerKind?: ReplProviderKind,
): Promise<TokenCounter> {
  if (providerKind && providerKind !== "scripted" && providerKind !== "ollama") {
    try {
      const mod = await import("@helm/provider-deepseek");
      return new mod.OpenAITokenCounter();
    } catch {
      // Fallback to CharTokenCounter when tokenizer package unavailable
    }
  }
  return new CharTokenCounter();
}
