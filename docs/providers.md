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

### `OpenAICompatibleProvider` & Presets (`@helm/provider-deepseek`)

Works with DeepSeek and any OpenAI-compatible Chat Completions SSE endpoint. Includes built-in presets for `deepseek`, `openai`, `openrouter`, `ollama`, and `groq`.

```typescript
import {
  OpenAICompatibleProvider,
  OpenAITokenCounter,
  createProviderFromPreset,
} from '@helm/provider-deepseek';

const provider = new OpenAICompatibleProvider({
  apiKey: process.env.DEEPSEEK_API_KEY!,
  model: 'deepseek-v4-flash',
  baseURL: 'https://api.deepseek.com', // optional override
  defaultHeaders: { 'X-Title': 'Helm' },
  includeUsage: true,                  // default: true
  maxRetries: 0,                       // let AgentLoop retryPolicy own retries
  streamingBus,                        // optional StreamingBus
});

// Or construct directly from a preset (reads provider env var automatically):
const openrouter = createProviderFromPreset('openrouter', { streamingBus });
openrouter.getModel();
openrouter.setModel('openai/gpt-4.1-mini');

const tokenCounter = new OpenAITokenCounter();
```

| Preset | Default Base URL | Default Model | API Key Env |
|--------|------------------|---------------|-------------|
| `deepseek` | `https://api.deepseek.com` | `deepseek-v4-flash` | `DEEPSEEK_API_KEY` |
| `openai` | `https://api.openai.com/v1` | `gpt-4.1-mini` | `OPENAI_API_KEY` |
| `openrouter` | `https://openrouter.ai/api/v1` | `anthropic/claude-sonnet-4` | `OPENROUTER_API_KEY` |
| `ollama` | `http://localhost:11434/v1` | `qwen2.5-coder` | optional (`OLLAMA_API_KEY`) |
| `groq` | `https://api.groq.com/openai/v1` | `llama-3.3-70b-versatile` | `GROQ_API_KEY` |

Key capabilities:
- Requests SSE token usage via `stream_options.include_usage` (default `true`) and handles final usage-only chunks without `choices`.
- Preserves `reasoningContent` across multi-turn tool-call round-trips.
- Sorts streamed tool call deltas by index and flags malformed JSON via `__parseError`.
- Exposes `getModel()` / `setModel(model)` for live model switching (paired with incremental cost tracking in `@helm/usage`).

### `FallbackProvider` (`@helm/runtime`)

Wraps an ordered list of `Provider` instances and fails over sequentially on non-abort errors (`AbortError` is rethrown immediately so cancellation remains deterministic).

```typescript
import { FallbackProvider } from '@helm/runtime';

const resilient = new FallbackProvider([primary, secondary], {
  onFallback: ({ fromIndex, toIndex, error }) => {
    console.warn(`Provider ${fromIndex} failed (${error.message}), trying ${toIndex}`);
  },
});
```

## Custom Provider

See [examples/basic/provider.ts](../examples/basic/provider.ts) for a complete runnable example.

## Using with the CLI

```bash
# Default scripted provider (no API key required)
pnpm repl

# Built-in provider presets
pnpm repl:deepseek --api-key=YOUR_KEY
pnpm repl --provider=openai --model=gpt-4.1-mini
pnpm repl --provider=openrouter --fallback-provider=groq
pnpm repl --provider=ollama --model=qwen2.5-coder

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
