# Providers

A Provider is any LLM backend implementing the `Provider` interface from `@helm/core`.

## Interface

```typescript
interface Provider {
  send(messages: Message[], signal?: AbortSignal): Promise<Message>;
  setTools?(tools: { name: string; description: string; parameters: Record<string, unknown> }[]): void;
}
```

- `send()` — sends conversation history to the LLM and returns the assistant `Message` (optionally including `toolCalls`, `reasoningContent`, `thinkingSignature`, `usage`, and `finishReason`).
- `setTools()` — optional; notifies the provider of available tool definitions before each turn.

### `ConfigurableProvider` (`@helm/provider-deepseek`)

Common interface implemented by both `OpenAICompatibleProvider` and `AnthropicProvider` and returned by `createProviderFromPreset(...)`:

```typescript
interface ConfigurableProvider extends Provider {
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
```

### Structured Output & JSON Schema Validation (`@helm/provider-deepseek`)

Both `OpenAICompatibleProvider` and `AnthropicProvider` support structured JSON output via `ResponseFormatOption` (forwarded through `createProviderFromPreset`):

```typescript
import {
  extractJsonFromText,
  validateJsonSchema,
  type ResponseFormatOption,
} from '@helm/provider-deepseek';

const format: ResponseFormatOption = {
  type: 'json_schema',
  name: 'repo_summary',
  strict: true,
  schema: {
    type: 'object',
    required: ['language', 'features'],
    properties: {
      language: { type: 'string' },
      features: { type: 'array', items: { type: 'string' }, minItems: 2 },
    },
    additionalProperties: false,
  },
};

const extracted = extractJsonFromText(response.content); // handles bare JSON, ```json fences, or embedded {...}
if (extracted.ok) {
  const check = validateJsonSchema(extracted.value, format.schema);
  // -> { valid: boolean, errors: string[] }
}
```

- `OpenAICompatibleProvider` forwards `response_format` in both streaming and non-streaming requests and automatically falls back from `json_schema` → `json_object` on HTTP 400 (coexisting cleanly with the `stream_options` 400 fallback).
- `AnthropicProvider` injects concise strict JSON/schema instructions into the top-level `system` block while preserving `cache_control: { type: "ephemeral" }` when `promptCaching` is enabled.
- `validateJsonSchema` is zero-dependency and validates `type` (including union arrays and `integer`), `required`, `properties`, `additionalProperties`, `items`, `enum`, `const`, `minLength`/`maxLength`, `minimum`/`maximum`/`exclusiveMinimum`/`exclusiveMaximum`, `minItems`/`maxItems`, `anyOf`/`oneOf`, with a depth cap against cyclic schemas.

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

### `AnthropicProvider` (`@helm/provider-deepseek`)

Zero-dependency native Anthropic Messages API provider built directly on Node 22 `fetch` with an incremental UTF-8/CRLF SSE parser. Used automatically by the `anthropic` and `cloudbase-anthropic` presets.

```typescript
import {
  AnthropicProvider,
  createProviderFromPreset,
  helmToAnthropicMessages,
  normalizeAnthropicURL,
} from '@helm/provider-deepseek';

const anthropic = new AnthropicProvider({
  apiKey: process.env.ANTHROPIC_API_KEY!,
  model: 'claude-sonnet-4-5',          // default: 'claude-sonnet-4'; supports [1m]/[200k] suffixes
  baseURL: 'https://api.anthropic.com', // normalized via normalizeAnthropicURL()
  maxTokens: 16384,
  anthropicVersion: '2023-06-01',
  authStyle: 'auto',                    // 'x-api-key' | 'bearer' | 'auto' (auto -> bearer on tcloudbasegateway.com)
  promptCaching: true,                  // adds ephemeral cache_control on system block & last tool (live getPromptCaching/setPromptCaching)
  responseFormat: { type: 'json_object' }, // optional ResponseFormatOption (live getResponseFormat/setResponseFormat)
  thinkingBudgetTokens: 4096,           // optional extended thinking budget
  streamingBus,
});

// Or via preset:
const cbAnthropic = createProviderFromPreset('cloudbase-anthropic', {
  model: 'hy4-flash[1m]',
  promptCaching: true,
  streamingBus,
});
```

Key capabilities:
- **URL & Auth normalization**: `normalizeAnthropicURL(baseURL)` handles `api.anthropic.com`, `/v1`, `/messages`, and CloudBase `/v1/ai/cloudbase` → `/v1/ai/cloudbase/v1/messages`. `authStyle: "auto"` sends `Authorization: Bearer` for `tcloudbasegateway.com` hosts and `x-api-key` otherwise.
- **Role alternation & thinking round-trips**: `helmToAnthropicMessages()` extracts system messages, merges consecutive `tool` results into `user` `tool_result` blocks, preserves `{ type: "thinking", thinking, signature }` when both `reasoningContent` and `thinkingSignature` are present, and optionally applies `cache_control: { type: "ephemeral" }` (toggleable via `getPromptCaching()` / `setPromptCaching(enabled)`).
- **Normalized usage & stop reasons**: normalizes `usage.inputTokens` to total input (`input_tokens + cache_read_input_tokens + cache_creation_input_tokens`) while populating `cachedTokens`, `cacheCreationTokens`, and `reasoningTokens` (`output_tokens_details.thinking_tokens`); maps `stop_reason` (`max_tokens` → `"length"`, `end_turn`/`stop_sequence` → `"stop"`, `tool_use` → `"tool_calls"`).
- **SSE streaming & errors**: emits `text_delta`, `thinking_delta`, and `tool_call_delta` on `StreamingBus`, flags invalid tool JSON with `__parseError`, classifies HTTP/SSE errors into `HelmError`, and rethrows `AbortError` cleanly.

### `OpenAICompatibleProvider` & Presets (`@helm/provider-deepseek`)

Works with DeepSeek and any OpenAI-compatible Chat Completions endpoint. Together with `AnthropicProvider`, `@helm/provider-deepseek` ships 9 built-in presets: `deepseek`, `openai`, `openrouter`, `ollama`, `groq`, `cloudbase`, `anthropic`, `cloudbase-anthropic`, and `custom`.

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
  stream: true,                        // default: true; set false for non-streaming requests
  reasoningEffort: 'medium',           // optional: 'low' | 'medium' | 'high'
  responseFormat: { type: 'json_object' }, // optional ResponseFormatOption (auto-falls back json_schema -> json_object on 400)
  defaultHeaders: { 'X-Title': 'Helm' },
  includeUsage: true,                  // default: true (auto-falls back on HTTP 400 stream_options error)
  maxRetries: 0,                       // let AgentLoop retryPolicy own retries
  streamingBus,                        // optional StreamingBus
});

// Or construct directly from any preset (dispatches OpenAICompatibleProvider vs AnthropicProvider by protocol):
const openrouter = createProviderFromPreset('openrouter', { maxTokens: 16384, streamingBus });
openrouter.getModel();
openrouter.setModel('openai/gpt-4.1-mini');
openrouter.setMaxTokens(32768);

// Context-window suffix annotations are stripped for API calls while preserving hints:
normalizeModelId('hy4-flash[1m]');
// -> { apiModel: 'hy4-flash', rawModel: 'hy4-flash[1m]', contextWindowHint: 1_000_000 }

const tokenCounter = new OpenAITokenCounter();
```

| Preset | Protocol | Default Base URL | Default Model | API Key Env |
|--------|----------|------------------|---------------|-------------|
| `deepseek` | `openai` | `https://api.deepseek.com` | `deepseek-v4-flash` | `DEEPSEEK_API_KEY` |
| `openai` | `openai` | `https://api.openai.com/v1` | `gpt-4.1-mini` | `OPENAI_API_KEY` |
| `gemini` | `openai` | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-2.5-flash` | `GEMINI_API_KEY` (fallback: `GOOGLE_API_KEY`; optional `GEMINI_BASE_URL` / `GEMINI_MODEL`) |
| `openrouter` | `openai` | `https://openrouter.ai/api/v1` | `anthropic/claude-sonnet-4` | `OPENROUTER_API_KEY` |
| `ollama` | `openai` | `http://localhost:11434/v1` | `qwen2.5-coder` | optional (`OLLAMA_API_KEY`) |
| `groq` | `openai` | `https://api.groq.com/openai/v1` | `llama-3.3-70b-versatile` | `GROQ_API_KEY` |
| `cloudbase` | `openai` | `CLOUDBASE_BASE_URL` or `https://${CLOUDBASE_ENV_ID}.api.tcloudbasegateway.com/v1/ai/cloudbase` | `hy4-flash` | `CLOUDBASE_API_KEY` |
| `anthropic` | `anthropic` (`x-api-key`) | `https://api.anthropic.com` | `claude-sonnet-4` | `ANTHROPIC_API_KEY` |
| `cloudbase-anthropic` | `anthropic` (`bearer`) | `CLOUDBASE_BASE_URL` or `https://${CLOUDBASE_ENV_ID}.api.tcloudbasegateway.com/v1/ai/cloudbase` | `hy4-flash` | `CLOUDBASE_API_KEY` |
| `custom` | `openai` | `HELM_BASE_URL` or `OPENAI_BASE_URL` (required via `--base-url` or env) | `gpt-4.1-mini` | optional (`HELM_API_KEY` / `OPENAI_API_KEY`) |

Key capabilities:
- Default output limit `maxTokens: 16384` with live `getMaxTokens()` / `setMaxTokens(n)` (validates positive finite integer).
- `normalizeModelId(model)` strips trailing context-window annotations like `[1m]`, `[200k]`, `[128k]`, `[512k]`, `[2m]` (case-insensitive) when sending requests (`apiModel`), while exposing `getRawModel()` and `getContextWindowHint()` (used by the CLI to auto-size `tokenBudget` when not explicitly configured).
- Requests SSE token usage via `stream_options.include_usage` (default `true`) with automatic HTTP 400 `stream_options` fallback (disables `includeUsage` and retries once without `stream_options`) and handles final usage-only chunks without `choices`.
- Supports structured output `responseFormat` (`json_object` / `json_schema` with automatic HTTP 400 fallback to `json_object`), non-streaming `stream: false` (still emitting assembled text/thinking/tool deltas to `onText`/`streamingBus`), and `reasoningEffort: "low" | "medium" | "high"` (`reasoning_effort`).
- Returns `finishReason` on the assembled assistant `Message` so `AgentLoop` can detect and handle `finishReason === "length"` truncation.
- Preserves `reasoningContent` across multi-turn tool-call round-trips and falls back to `delta.reasoning` when `delta.reasoning_content` is absent (for OpenRouter/proxy compatibility).
- Sorts streamed tool call deltas by index, synthesizes deterministic `call_${index}` IDs when an endpoint omits `tool_call.id`, flags malformed JSON via `__parseError`, and preserves HTTP status codes on fallback `"unknown"` errors.
- Exposes `getModel()` / `setModel(model)` for live model switching (re-normalizing suffix annotations and pairing with incremental cost tracking in `@helm/usage`).

### `FallbackProvider` (`@helm/runtime`)

Wraps an ordered list of `Provider` instances and fails over sequentially on non-abort errors (short-circuits pre-aborted signals and rethrows `AbortError` immediately so cancellation remains deterministic). Tracks `lastUsedIndex` via `getLastUsedIndex()` / `getLastUsedProvider()` (used by CLI `BuiltProvider.getActiveProviderMeta()` and `UsageTracker.recordTokens(tokens, override)` to price fallback turns accurately without mutating the primary session model), supports an optional `shouldFallback?: (err, index) => boolean` gate, forwards `setTools()`, `getModel()` / `setModel()`, `getRawModel()`, `getContextWindowHint()`, `getMaxTokens()` / `setMaxTokens()`, `getPromptCaching()` / `setPromptCaching()`, `getResponseFormat()` / `setResponseFormat()`, and `setStreamingBus()`, and isolates errors thrown by `onFallback`.

```typescript
import { FallbackProvider } from '@helm/runtime';

const resilient = new FallbackProvider([primary, secondary], {
  shouldFallback: (err) => !String(err).includes('invalid_api_key'),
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

# Native Anthropic Messages API presets (with prompt caching)
ANTHROPIC_API_KEY=sk-ant-... pnpm repl --provider=anthropic --model=claude-sonnet-4-5 --prompt-cache
CLOUDBASE_API_KEY=... pnpm repl --provider=cloudbase-anthropic --model=hy4-flash[1m] --prompt-cache

# Google Gemini preset (GEMINI_API_KEY or GOOGLE_API_KEY fallback)
GEMINI_API_KEY=... pnpm repl --provider=gemini --model=gemini-2.5-pro[1m]

# Structured JSON / JSON Schema output in headless ask mode
helm ask "Describe TypeScript as JSON" --provider=cloudbase --schema=./schema.json --json

# OpenAI-compatible provider presets & fallback billing
pnpm repl:deepseek --api-key=YOUR_KEY
pnpm repl --provider=cloudbase --model=hy4-flash[1m] --max-tokens=16384
pnpm repl --provider=openai --model=o4-mini --reasoning-effort=medium
pnpm repl --provider=openrouter --fallback-provider=gemini --fallback-model=gemini-2.5-flash --no-stream
pnpm repl --provider=ollama --model=qwen2.5-coder

# Custom OpenAI-compatible endpoint
pnpm repl --provider=custom --model=my-model --base-url=https://example.com/v1

# Live secret-scrubbed provider connectivity probe
helm doctor --probe --provider=gemini --model=gemini-2.5-flash --json
helm doctor --probe --provider=anthropic --model=claude-sonnet-4-5 --json
helm doctor --probe --provider=cloudbase-anthropic --model=hy4-flash[1m] --json
```

## Live Connectivity Probing (`probeProvider`)

`probeProvider(options: ProbeProviderOptions): Promise<ProbeProviderResult>` sends a minimal non-streaming `max_tokens: 1` request across all 10 presets (handling `[1m]`/`[200k]` normalization, OpenAI `/chat/completions`, and Anthropic `/v1/messages` with `x-api-key` or CloudBase `Bearer` auth + `anthropic-version: 2023-06-01`), bounded by `timeoutMs` (default `10_000`) and strictly scrubbing API keys/Bearer tokens (`[REDACTED]`) from all outputs and error hints.

```typescript
import { probeProvider } from '@helm/provider-deepseek';

const res = await probeProvider({
  provider: 'cloudbase-anthropic',
  model: 'hy4-flash[1m]',
  timeoutMs: 10_000,
});
// -> { ok, provider, protocol, model, requestedModel?, baseUrl, statusCode?, latencyMs, error?, errorCategory?, hint? }
```

## Error Handling & Context-Overflow Recovery

Providers should throw `HelmError` via `providerError(...)` from `@helm/core`:

```typescript
import { providerError, isContextLengthError } from '@helm/core';

throw providerError('Rate limit exceeded', 'rate_limit', { retryable: true });
```

- Both `OpenAICompatibleProvider` and `AnthropicProvider` classify HTTP `400`/`413`/`422` (and Anthropic SSE errors) matching `isContextLengthError(...)` as `providerError("context_overflow", ..., status)` (`retryable: false`; excluding `401`/`403`/`429` auth/rate-limit errors).
- `AgentLoop` catches `isContextLengthError(err)` and automatically runs compaction (with fallback `pruneToolOutputs`) up to `maxOverflowRecoveries` (default `2`) times without burning a network retry slot, emitting a `"compaction"` event with `reason: "context_overflow"`, and retries once if context shrank.
- Other retryable errors are classified (`classifyAgentError`) and retried based on `AgentLoop`'s configured `retryPolicy`.
