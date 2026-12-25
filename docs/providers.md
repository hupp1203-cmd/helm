# Providers

A Provider is any LLM backend implementing the `Provider` interface from `@helm/core`.

## Interface

```typescript
interface Provider {
  send(messages: Message[], signal?: AbortSignal): Promise<Message>;
  setTools?(tools: { name: string; description: string; parameters: Record<string, unknown> }[]): void;
}
```

- `send()` — sends conversation history to the LLM and returns the assistant `Message` (optionally including `toolCalls`, `reasoningContent`, `usage`, and `finishReason`).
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

Works with DeepSeek and any OpenAI-compatible Chat Completions SSE endpoint. Includes 7 built-in presets: `deepseek`, `openai`, `openrouter`, `ollama`, `groq`, `cloudbase`, and `custom`.

```typescript
import {
  OpenAICompatibleProvider,
  OpenAITokenCounter,
  createProviderFromPreset,
  normalizeModelId,
} from '@helm/provider-deepseek';

const provider = new OpenAICompatibleProvider({
  apiKey: process.env.DEEPSEEK_API_KEY!,
  model: 'deepseek-v4-flash',
  baseURL: 'https://api.deepseek.com', // optional override
  maxTokens: 16384,                    // default: 16384
  defaultHeaders: { 'X-Title': 'Helm' },
  includeUsage: true,                  // default: true
  maxRetries: 0,                       // let AgentLoop retryPolicy own retries
  streamingBus,                        // optional StreamingBus
});

// Or construct directly from a preset (reads provider env var automatically):
const openrouter = createProviderFromPreset('openrouter', { maxTokens: 16384, streamingBus });
openrouter.getModel();
openrouter.setModel('openai/gpt-4.1-mini');
openrouter.setMaxTokens(32768);

// Context-window suffix annotations are stripped for API calls while preserving hints:
normalizeModelId('hy4-flash[1m]');
// -> { apiModel: 'hy4-flash', rawModel: 'hy4-flash[1m]', contextWindowHint: 1_000_000 }

const tokenCounter = new OpenAITokenCounter();
```

| Preset | Default Base URL | Default Model | API Key Env |
|--------|------------------|---------------|-------------|
| `deepseek` | `https://api.deepseek.com` | `deepseek-v4-flash` | `DEEPSEEK_API_KEY` |
| `openai` | `https://api.openai.com/v1` | `gpt-4.1-mini` | `OPENAI_API_KEY` |
| `openrouter` | `https://openrouter.ai/api/v1` | `anthropic/claude-sonnet-4` | `OPENROUTER_API_KEY` |
| `ollama` | `http://localhost:11434/v1` | `qwen2.5-coder` | optional (`OLLAMA_API_KEY`) |
| `groq` | `https://api.groq.com/openai/v1` | `llama-3.3-70b-versatile` | `GROQ_API_KEY` |
| `cloudbase` | `CLOUDBASE_BASE_URL` or `https://${CLOUDBASE_ENV_ID}.api.tcloudbasegateway.com/v1/ai/cloudbase` | `hy4-flash` | `CLOUDBASE_API_KEY` |
| `custom` | `HELM_BASE_URL` or `OPENAI_BASE_URL` (required via `--base-url` or env) | `gpt-4.1-mini` | optional (`HELM_API_KEY` / `OPENAI_API_KEY`) |

Key capabilities:
- Default output limit `maxTokens: 16384` with live `getMaxTokens()` / `setMaxTokens(n)` (validates positive finite integer).
- `normalizeModelId(model)` strips trailing context-window annotations like `[1m]`, `[200k]`, `[128k]`, `[512k]`, `[2m]` (case-insensitive) when sending requests (`apiModel`), while exposing `getRawModel()` and `getContextWindowHint()` (used by the CLI to auto-size `tokenBudget` when not explicitly configured).
- Requests SSE token usage via `stream_options.include_usage` (default `true`) and handles final usage-only chunks without `choices`.
- Returns `finishReason` on the assembled assistant `Message` so `AgentLoop` can detect and handle `finishReason === "length"` truncation.
- Preserves `reasoningContent` across multi-turn tool-call round-trips and falls back to `delta.reasoning` when `delta.reasoning_content` is absent (for OpenRouter/proxy compatibility).
- Sorts streamed tool call deltas by index, synthesizes deterministic `call_${index}` IDs when an endpoint omits `tool_call.id`, flags malformed JSON via `__parseError`, and preserves HTTP status codes on fallback `"unknown"` errors.
- Exposes `getModel()` / `setModel(model)` for live model switching (re-normalizing suffix annotations and pairing with incremental cost tracking in `@helm/usage`).

### `FallbackProvider` (`@helm/runtime`)

Wraps an ordered list of `Provider` instances and fails over sequentially on non-abort errors (short-circuits pre-aborted signals and rethrows `AbortError` immediately so cancellation remains deterministic). Forwards `setTools()`, `getModel()` / `setModel()` (to primary), and `getMaxTokens()` / `setMaxTokens()` (across all wrapped providers), and isolates errors thrown by `onFallback`.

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
pnpm repl --provider=cloudbase --model=hy4-flash[1m] --max-tokens=16384
pnpm repl --provider=openai --model=gpt-4.1-mini
pnpm repl --provider=openrouter --fallback-provider=groq
pnpm repl --provider=ollama --model=qwen2.5-coder

# Custom OpenAI-compatible endpoint
pnpm repl --provider=custom --model=my-model --base-url=https://example.com/v1
```

## Error Handling

Providers should throw `HelmError` via `providerError(...)` from `@helm/core`:

```typescript
import { providerError } from '@helm/core';

throw providerError('Rate limit exceeded', 'rate_limit', { retryable: true });
```

`AgentLoop` catches, classifies (`classifyAgentError`), and retries based on its configured `retryPolicy`.
