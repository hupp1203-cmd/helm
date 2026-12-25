import type { Message, Provider } from "@helm/core";

export interface FallbackProviderOptions {
  onFallback?: (info: { fromIndex: number; toIndex: number; error: Error }) => void;
  /**
   * Optional predicate controlling whether an error from `providers[index]`
   * should trigger fallback to the next provider.
   * Defaults to falling back on all non-abort errors.
   */
  shouldFallback?: (err: unknown, index: number) => boolean;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof Error && (err.name === "AbortError" || (err as NodeJS.ErrnoException).code === "ABORT_ERR")) {
    return true;
  }
  return false;
}

interface ConfigurableProvider extends Provider {
  getModel?(): string;
  setModel?(model: string): void;
  getRawModel?(): string;
  getContextWindowHint?(): number | undefined;
  getMaxTokens?(): number;
  setMaxTokens?(maxTokens: number): void;
  getPromptCaching?(): boolean;
  setPromptCaching?(enabled: boolean): void;
  getResponseFormat?(): unknown;
  setResponseFormat?(format: unknown): void;
  setStreamingBus?(bus: unknown): void;
}

/**
 * Wraps an ordered list of Providers and falls back to the next provider on
 * non-abort errors (optionally gated by `shouldFallback`). AbortError is
 * rethrown immediately so cancellation works deterministically.
 */
export class FallbackProvider implements Provider {
  private readonly providers: Provider[];
  private readonly onFallback?: FallbackProviderOptions["onFallback"];
  private readonly shouldFallback?: FallbackProviderOptions["shouldFallback"];
  private lastUsedIndex = 0;

  constructor(providers: Provider[], options: FallbackProviderOptions = {}) {
    if (providers.length === 0) {
      throw new Error("FallbackProvider requires at least one provider");
    }
    this.providers = [...providers];
    this.onFallback = options.onFallback;
    this.shouldFallback = options.shouldFallback;
  }

  getLastUsedIndex(): number {
    return this.lastUsedIndex;
  }

  getLastUsedProvider(): Provider {
    return this.providers[this.lastUsedIndex]!;
  }

  setTools(tools: Parameters<NonNullable<Provider["setTools"]>>[0]): void {
    for (const p of this.providers) {
      p.setTools?.(tools);
    }
  }

  getModel(): string | undefined {
    return (this.providers[0] as ConfigurableProvider).getModel?.();
  }

  setModel(model: string): void {
    (this.providers[0] as ConfigurableProvider).setModel?.(model);
  }

  getRawModel(): string | undefined {
    return (this.providers[0] as ConfigurableProvider).getRawModel?.();
  }

  getContextWindowHint(): number | undefined {
    return (this.providers[0] as ConfigurableProvider).getContextWindowHint?.();
  }

  getMaxTokens(): number | undefined {
    return (this.providers[0] as ConfigurableProvider).getMaxTokens?.();
  }

  setMaxTokens(maxTokens: number): void {
    for (const p of this.providers) {
      (p as ConfigurableProvider).setMaxTokens?.(maxTokens);
    }
  }

  getPromptCaching(): boolean | undefined {
    return (this.providers[0] as ConfigurableProvider).getPromptCaching?.();
  }

  setPromptCaching(enabled: boolean): void {
    for (const p of this.providers) {
      (p as ConfigurableProvider).setPromptCaching?.(enabled);
    }
  }

  getResponseFormat(): unknown {
    return (this.providers[0] as ConfigurableProvider).getResponseFormat?.();
  }

  setResponseFormat(format: unknown): void {
    for (const p of this.providers) {
      (p as ConfigurableProvider).setResponseFormat?.(format);
    }
  }

  setStreamingBus(bus: unknown): void {
    for (const p of this.providers) {
      (p as ConfigurableProvider).setStreamingBus?.(bus);
    }
  }

  async send(messages: Message[], signal?: AbortSignal): Promise<Message> {
    if (signal?.aborted) {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    }
    let lastError: Error | undefined;
    for (let i = 0; i < this.providers.length; i++) {
      const provider = this.providers[i]!;
      try {
        const result = await provider.send(messages, signal);
        this.lastUsedIndex = i;
        return result;
      } catch (err) {
        if (isAbortError(err, signal)) {
          throw err;
        }
        const error = err instanceof Error ? err : new Error(String(err));
        lastError = error;
        if (i + 1 < this.providers.length) {
          if (this.shouldFallback && !this.shouldFallback(err, i)) {
            throw err;
          }
          try {
            this.onFallback?.({ fromIndex: i, toIndex: i + 1, error });
          } catch {
            // Isolate observer callback failures so fallback still proceeds
          }
        }
      }
    }
    throw lastError ?? new Error("All providers failed");
  }
}
