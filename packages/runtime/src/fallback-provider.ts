import type { Message, Provider } from "@helm/core";

export interface FallbackProviderOptions {
  onFallback?: (info: { fromIndex: number; toIndex: number; error: Error }) => void;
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
  getMaxTokens?(): number;
  setMaxTokens?(maxTokens: number): void;
}

/**
 * Wraps an ordered list of Providers and falls back to the next provider on
 * non-abort errors. AbortError is rethrown immediately so cancellation works
 * deterministically.
 */
export class FallbackProvider implements Provider {
  private readonly providers: Provider[];
  private readonly onFallback?: FallbackProviderOptions["onFallback"];

  constructor(providers: Provider[], options: FallbackProviderOptions = {}) {
    if (providers.length === 0) {
      throw new Error("FallbackProvider requires at least one provider");
    }
    this.providers = [...providers];
    this.onFallback = options.onFallback;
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

  getMaxTokens(): number | undefined {
    return (this.providers[0] as ConfigurableProvider).getMaxTokens?.();
  }

  setMaxTokens(maxTokens: number): void {
    for (const p of this.providers) {
      (p as ConfigurableProvider).setMaxTokens?.(maxTokens);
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
        return await provider.send(messages, signal);
      } catch (err) {
        if (isAbortError(err, signal)) {
          throw err;
        }
        const error = err instanceof Error ? err : new Error(String(err));
        lastError = error;
        if (i + 1 < this.providers.length) {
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
