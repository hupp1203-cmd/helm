# Providers

A Provider is any LLM backend implementing the `Provider` interface from `@helm/core`.

## Interface

```typescript
interface Provider {
  send(messages: Message[], signal?: AbortSignal): Promise<Message>;
  setTools?(tools: { name: string; description: string; parameters: Record<string, unknown> }[]): void;
}
```

- `send()` — sends conversation history to the LLM and returns the assistant `Message` (optionally including `toolCalls`, `reasoningContent`, and `usage`).
- `setTools()` — optional; notifies the provider of available tool definitions before each turn.

## Built-in Providers

### `ScriptedProvider` (`@helm/runtime`)

Returns pre-defined responses for deterministic tests, evals, and offline demos.

```typescript
import { ScriptedProvider } from '@helm/runtime';

const provider = new ScriptedProvider([
  { role: 'assistant', content: 'Hello!' },
  {
    role: 'assistant',
    content: '',
    toolCalls: [{ id: 'tc1', name: 'echo', args: { text: 'hi' } }],
  },
]);
```

### `OpenAICompatibleProvider` (`@helm/provider-deepseek`)

Works with DeepSeek and any OpenAI-compatible Chat Completions SSE endpoint.

```typescript
import { OpenAICompatibleProvider, OpenAITokenCounter } from '@helm/provider-deepseek';

const provider = new OpenAICompatibleProvider({
  apiKey: process.env.DEEPSEEK_API_KEY!,
  model: 'deepseek-v4-flash',
  baseURL: 'https://api.deepseek.com', // optional override
  includeUsage: true,                  // default: true
  maxRetries: 0,                       // let AgentLoop retryPolicy own retries
  streamingBus,                        // optional StreamingBus
});

const tokenCounter = new OpenAITokenCounter();
```

Key capabilities:
- Requests SSE token usage via `stream_options.include_usage` (default `true`) and handles final usage-only chunks without `choices`.
- Preserves `reasoningContent` across multi-turn tool-call round-trips.
- Sorts streamed tool call deltas by index and flags malformed JSON via `__parseError`.

## Custom Provider

See [examples/basic/provider.ts](../examples/basic/provider.ts) for a complete runnable example.

## Using with the CLI

```bash
# Default scripted provider (no API key required)
pnpm repl

# DeepSeek provider
pnpm repl:deepseek --api-key=YOUR_KEY

# Custom OpenAI-compatible endpoint
pnpm repl --provider=deepseek --model=my-model --base-url=https://example.com/v1
```

## Error Handling

Providers should throw `HelmError` via `providerError(...)` from `@helm/core`:

```typescript
import { providerError } from '@helm/core';

throw providerError('Rate limit exceeded', 'rate_limit', { retryable: true });
```

`AgentLoop` catches, classifies (`classifyAgentError`), and retries based on its configured `retryPolicy`.
