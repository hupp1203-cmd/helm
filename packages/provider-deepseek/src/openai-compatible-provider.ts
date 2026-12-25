import type { Message, ToolCall, TokenUsageSummary } from "@helm/core";
import { HelmError, isContextLengthError, providerError, type StreamingBus } from "@helm/core";
import OpenAI from "openai";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { ResponseFormatOption } from "./json-schema.js";
import type { ConfigurableProvider } from "./presets.js";

// ── Configuration ──────────────────────────────────────────────────────────

export interface OpenAICompatibleProviderOptions {
  /** API key (caller responsibility — read from env). */
  apiKey: string;
  /** Model name. Default: "deepseek-v4-flash" (cheaper for testing). */
  model?: string;
  /** Base URL for the OpenAI-compatible endpoint. Default: DeepSeek. */
  baseURL?: string;
  /** Max tokens for the completion. Default: 16384. */
  maxTokens?: number;
  /** Sampling temperature. Default: 0.7. */
  temperature?: number;
  /** SDK-level retries. Default: 0 so AgentLoop retryPolicy owns retry journaling. */
  maxRetries?: number;
  /** Request timeout in ms passed to the OpenAI SDK client. */
  timeout?: number;
  /** Default HTTP headers passed to the OpenAI SDK client (e.g. OpenRouter headers). */
  defaultHeaders?: Record<string, string>;
  /** Request token usage in SSE streams via stream_options.include_usage. Default: true. */
  includeUsage?: boolean;
  /** Whether to use SSE streaming (`stream: true`). Default: true. */
  stream?: boolean;
  /** Optional reasoning effort level forwarded as `reasoning_effort` when set. */
  reasoningEffort?: "low" | "medium" | "high";
  /** Optional structured output format (`json_object` or `json_schema`). */
  responseFormat?: ResponseFormatOption;
  /**
   * Streaming text callback. When set, each text delta from the SSE
   * stream is passed here before assembly.
   */
  onText?: (text: string) => void;
  /**
   * StreamingBus for emitting streaming events. When set, each SSE
   * delta (text, tool call, thinking) is emitted as a StreamingEvent.
   */
  streamingBus?: StreamingBus;
}

const DEFAULT_MODEL = "deepseek-v4-flash";
const DEFAULT_BASE_URL = "https://api.deepseek.com";
const DEFAULT_MAX_TOKENS = 16384;
const DEFAULT_TEMPERATURE = 0.7;

// ── Model ID normalization ─────────────────────────────────────────────────

export interface NormalizedModelId {
  /** Model identifier sent in OpenAI-compatible API requests (annotation stripped). */
  apiModel: string;
  /** Original trimmed model identifier as provided by the user/config. */
  rawModel: string;
  /** Parsed context window hint in tokens when a suffix like `[1m]` or `[200k]` is present. */
  contextWindowHint?: number;
}

const CONTEXT_WINDOW_SUFFIX_RE = /^(.+?)\s*\[(\d+(?:\.\d+)?)\s*([km])\]$/i;

/**
 * Strip Claude-style trailing context-window annotations (e.g. `[1m]`, `[200k]`,
 * `[128k]`, `[512k]`, `[2m]`) when sending model names to OpenAI-compatible APIs,
 * while surfacing the parsed `contextWindowHint` in tokens.
 */
export function normalizeModelId(model: string): NormalizedModelId {
  const rawModel = model.trim();
  const match = rawModel.match(CONTEXT_WINDOW_SUFFIX_RE);
  if (!match) {
    return { apiModel: rawModel, rawModel };
  }

  const base = match[1]!.trim();
  const qty = Number.parseFloat(match[2]!);
  const unit = match[3]!.toLowerCase();
  const multiplier = unit === "m" ? 1_000_000 : 1_000;
  const hint = Math.round(qty * multiplier);

  if (!base || !Number.isFinite(hint) || hint <= 0) {
    return { apiModel: rawModel, rawModel };
  }

  return {
    apiModel: base,
    rawModel,
    contextWindowHint: hint,
  };
}

// ── Streaming accumulator ──────────────────────────────────────────────────

interface AccumulatingToolCall {
  id: string;
  index: number;
  name: string;
  arguments: string;
}

interface StreamAccumulator {
  content: string;
  reasoningContent: string;
  toolCalls: Map<number, AccumulatingToolCall>;
  finishReason: string | null;
  usage?: TokenUsageSummary;
}

function createAccumulator(): StreamAccumulator {
  return {
    content: "",
    reasoningContent: "",
    toolCalls: new Map(),
    finishReason: null,
  };
}

function assembleToolCalls(
  acc: StreamAccumulator,
): ToolCall[] | undefined {
  if (acc.toolCalls.size === 0) return undefined;

  const sorted = [...acc.toolCalls.values()].sort((a, b) => a.index - b.index);
  const calls: ToolCall[] = [];
  for (const tc of sorted) {
    let args: Record<string, unknown> = {};
    const trimmed = tc.arguments.trim();
    if (trimmed.length > 0) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        } else {
          args = {
            __parseError: "Invalid JSON arguments",
            __rawArguments: tc.arguments,
          };
        }
      } catch {
        args = {
          __parseError: "Invalid JSON arguments",
          __rawArguments: tc.arguments,
        };
      }
    }
    calls.push({
      id: tc.id || `call_${tc.index}`,
      name: tc.name,
      args,
    });
  }
  return calls.length > 0 ? calls : undefined;
}

// ── Message conversion: Helm → OpenAI ─────────────────────────────────────

function helmToOpenAIMessages(
  messages: Message[],
): ChatCompletionMessageParam[] {
  const openaiMessages: ChatCompletionMessageParam[] = [];

  for (const msg of messages) {
    switch (msg.role) {
      case "system":
        openaiMessages.push({ role: "system", content: msg.content });
        break;

      case "user":
        openaiMessages.push({ role: "user", content: msg.content });
        break;

      case "assistant": {
        const hasToolCalls = Boolean(msg.toolCalls && msg.toolCalls.length > 0);
        const assistantMsg: ChatCompletionMessageParam = {
          role: "assistant",
          content: hasToolCalls ? (msg.content || null) : msg.content,
        };
        const extras = assistantMsg as unknown as Record<string, unknown>;
        if (hasToolCalls && msg.toolCalls) {
          extras.tool_calls = msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.args),
            },
          }));
        }
        if (msg.reasoningContent) {
          extras.reasoning_content = msg.reasoningContent;
        }
        openaiMessages.push(assistantMsg);
        break;
      }

      case "tool":
        openaiMessages.push({
          role: "tool",
          content: msg.content,
          tool_call_id: msg.toolCallId,
        });
        break;

      default: {
        const unknownMsg = msg as unknown as { role: string; content: string };
        openaiMessages.push({
          role: unknownMsg.role as "system",
          content: unknownMsg.content,
        } as ChatCompletionMessageParam);
        break;
      }
    }
  }

  return openaiMessages;
}

// ── Tool definition conversion: Helm → OpenAI ─────────────────────────────

interface HelmToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

function helmToOpenAITools(
  tools?: HelmToolDef[],
): OpenAI.Chat.Completions.ChatCompletionTool[] | undefined {
  if (!tools || tools.length === 0) return undefined;

  return tools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters as Record<string, unknown>,
    },
  }));
}

// ── Error mapping: OpenAI SDK errors → HelmError ──────────────────────────

function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof OpenAI.APIUserAbortError) return true;
  return err instanceof Error && err.name === "AbortError";
}

function classifyOpenAIError(err: unknown): HelmError {
  if (err instanceof OpenAI.APIConnectionTimeoutError) {
    return providerError(
      "timeout",
      `Request timeout: ${getErrorMessage(err)}`,
      undefined,
      err,
    );
  }
  if (err instanceof OpenAI.APIConnectionError) {
    return providerError(
      "network",
      `Network error: ${getErrorMessage(err)}`,
      undefined,
      err,
    );
  }

  let status: number | undefined;
  if (typeof err === "object" && err !== null) {
    const apiErr = err as Record<string, unknown>;
    if (typeof apiErr.status === "number" && Number.isFinite(apiErr.status)) {
      status = apiErr.status;
    }

    if (status === 401 || status === 403) {
      return providerError(
        "auth_failure",
        `Authentication failed (${status}): ${getErrorMessage(err)}`,
        status,
        err,
      );
    }
    if (status === 408) {
      return providerError(
        "timeout",
        `Request timeout (408): ${getErrorMessage(err)}`,
        408,
        err,
      );
    }
    if (status === 429) {
      return providerError(
        "rate_limit",
        `Rate limited (429): ${getErrorMessage(err)}`,
        429,
        err,
      );
    }
    if (status === 400 || status === 413 || status === 422) {
      const topMsg = getErrorMessage(err);
      const nestedErr =
        typeof apiErr.error === "object" && apiErr.error !== null
          ? (apiErr.error as Record<string, unknown>)
          : undefined;
      const nestedCode = typeof nestedErr?.code === "string" ? nestedErr.code : "";
      const nestedMsg = typeof nestedErr?.message === "string" ? nestedErr.message : "";
      const combined = [topMsg, nestedCode, nestedMsg].filter(Boolean).join(" ");
      if (isContextLengthError(combined)) {
        return providerError(
          "context_overflow",
          `Context overflow (${status}): ${topMsg}`,
          status,
          err,
        );
      }
    }
    if (status !== undefined && status >= 500) {
      return providerError(
        "server_error",
        `Server error (${status}): ${getErrorMessage(err)}`,
        status,
        err,
      );
    }

    const errType = (apiErr.type as string) || "";
    const errName = (apiErr.name as string) || "";

    if (
      errType === "api_connection_error" ||
      errName === "APIConnectionError" ||
      errName === "ConnectionError"
    ) {
      return providerError(
        "network",
        `Network error: ${getErrorMessage(err)}`,
        status,
        err,
      );
    }

    if (
      errType === "api_timeout_error" ||
      errName === "APITimeoutError" ||
      errName === "APIConnectionTimeoutError" ||
      errName === "TimeoutError"
    ) {
      return providerError(
        "timeout",
        `Request timeout: ${getErrorMessage(err)}`,
        status,
        err,
      );
    }
  }

  return providerError(
    "unknown",
    status !== undefined
      ? `Unexpected error (${status}): ${getErrorMessage(err)}`
      : `Unexpected error: ${getErrorMessage(err)}`,
    status,
    err,
  );
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null) {
    const msg = (err as Record<string, unknown>).message;
    if (typeof msg === "string") return msg;
  }
  return String(err);
}

function extractUsage(chunk: unknown): TokenUsageSummary | undefined {
  if (typeof chunk !== "object" || chunk === null) return undefined;
  const rawUsage = (chunk as Record<string, unknown>).usage;
  if (typeof rawUsage !== "object" || rawUsage === null) return undefined;
  const u = rawUsage as Record<string, unknown>;
  const inputTokens = typeof u.prompt_tokens === "number" ? u.prompt_tokens : undefined;
  const outputTokens = typeof u.completion_tokens === "number" ? u.completion_tokens : undefined;
  if (inputTokens === undefined && outputTokens === undefined) return undefined;

  const promptDetails =
    typeof u.prompt_tokens_details === "object" && u.prompt_tokens_details !== null
      ? (u.prompt_tokens_details as Record<string, unknown>)
      : undefined;
  const completionDetails =
    typeof u.completion_tokens_details === "object" && u.completion_tokens_details !== null
      ? (u.completion_tokens_details as Record<string, unknown>)
      : undefined;

  const cachedTokens =
    typeof promptDetails?.cached_tokens === "number"
      ? promptDetails.cached_tokens
      : typeof u.prompt_cache_hit_tokens === "number"
        ? u.prompt_cache_hit_tokens
        : undefined;
  const reasoningTokens =
    typeof completionDetails?.reasoning_tokens === "number"
      ? completionDetails.reasoning_tokens
      : undefined;

  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

function isStreamOptionsUnsupportedError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const apiErr = err as Record<string, unknown>;
  if (apiErr.status !== 400) return false;
  if (getErrorMessage(err).toLowerCase().includes("stream_options")) {
    return true;
  }
  if (typeof apiErr.error === "object" && apiErr.error !== null) {
    const nested = apiErr.error as Record<string, unknown>;
    if (
      typeof nested.param === "string" &&
      nested.param.toLowerCase().includes("stream_options")
    ) {
      return true;
    }
    if (
      typeof nested.message === "string" &&
      nested.message.toLowerCase().includes("stream_options")
    ) {
      return true;
    }
  }
  return false;
}

function isJsonSchemaUnsupportedError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const apiErr = err as Record<string, unknown>;
  if (apiErr.status !== 400) return false;
  const matches = (s: string): boolean => {
    const lower = s.toLowerCase();
    return (
      lower.includes("json_schema") ||
      lower.includes("response_format") ||
      lower.includes("structured output")
    );
  };
  if (matches(getErrorMessage(err))) return true;
  if (typeof apiErr.error === "object" && apiErr.error !== null) {
    const nested = apiErr.error as Record<string, unknown>;
    if (typeof nested.param === "string" && matches(nested.param)) return true;
    if (typeof nested.message === "string" && matches(nested.message)) return true;
  }
  return false;
}

function buildOpenAIResponseFormat(
  fmt: ResponseFormatOption | undefined,
  downgradeSchema: boolean,
): OpenAI.Chat.Completions.ChatCompletionCreateParams["response_format"] | undefined {
  if (!fmt) return undefined;
  if (fmt.type === "json_object" || downgradeSchema) {
    return { type: "json_object" };
  }
  return {
    type: "json_schema",
    json_schema: {
      name: fmt.name,
      schema: fmt.schema,
      ...(fmt.strict !== undefined ? { strict: fmt.strict } : {}),
    },
  };
}

// ── Provider ───────────────────────────────────────────────────────────────

export class OpenAICompatibleProvider implements ConfigurableProvider {
  private client: OpenAI;
  private model: string;
  private rawModel: string;
  private contextWindowHint?: number;
  private maxTokens: number;
  private temperature: number;
  private includeUsage: boolean;
  private stream: boolean;
  private reasoningEffort?: "low" | "medium" | "high";
  private responseFormat?: ResponseFormatOption;
  private jsonSchemaUnsupported = false;
  private onText?: (text: string) => void;
  private _streamingBus?: StreamingBus;

  /** Optional: tools to include in every request (set by AgentLoop). */
  private _tools?: HelmToolDef[];

  constructor(options: OpenAICompatibleProviderOptions) {
    this.client = new OpenAI({
      apiKey: options.apiKey,
      baseURL: options.baseURL ?? DEFAULT_BASE_URL,
      maxRetries: options.maxRetries ?? 0,
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
      ...(options.defaultHeaders ? { defaultHeaders: options.defaultHeaders } : {}),
    });
    const normalized = normalizeModelId(options.model ?? DEFAULT_MODEL);
    this.model = normalized.apiModel || DEFAULT_MODEL;
    this.rawModel = normalized.rawModel || DEFAULT_MODEL;
    this.contextWindowHint = normalized.contextWindowHint;
    if (options.maxTokens !== undefined) {
      if (
        !Number.isFinite(options.maxTokens) ||
        !Number.isInteger(options.maxTokens) ||
        options.maxTokens <= 0
      ) {
        throw new Error("maxTokens must be a positive finite integer");
      }
      this.maxTokens = options.maxTokens;
    } else {
      this.maxTokens = DEFAULT_MAX_TOKENS;
    }
    this.temperature = options.temperature ?? DEFAULT_TEMPERATURE;
    this.includeUsage = options.includeUsage ?? true;
    this.stream = options.stream ?? true;
    this.reasoningEffort = options.reasoningEffort;
    this.responseFormat = options.responseFormat;
    this.onText = options.onText;
    this._streamingBus = options.streamingBus;
  }

  /** Get active normalized API model identifier (context-window annotations stripped). */
  getModel(): string {
    return this.model;
  }

  /** Get the original raw model string configured (including any `[1m]` / `[200k]` suffix). */
  getRawModel(): string {
    return this.rawModel;
  }

  /** Get parsed context-window hint in tokens if the model ID included a suffix like `[1m]`. */
  getContextWindowHint(): number | undefined {
    return this.contextWindowHint;
  }

  /** Switch active model identifier for subsequent requests (re-normalizes suffix annotations). */
  setModel(model: string): void {
    const trimmed = model.trim();
    if (!trimmed) {
      throw new Error("Model name must be non-empty");
    }
    const normalized = normalizeModelId(trimmed);
    if (!normalized.apiModel) {
      throw new Error("Model name must be non-empty");
    }
    this.model = normalized.apiModel;
    this.rawModel = normalized.rawModel;
    this.contextWindowHint = normalized.contextWindowHint;
    this.jsonSchemaUnsupported = false;
  }

  /** Get active max_tokens limit for completions. */
  getMaxTokens(): number {
    return this.maxTokens;
  }

  /** Update max_tokens limit for subsequent requests. */
  setMaxTokens(maxTokens: number): void {
    if (!Number.isFinite(maxTokens) || !Number.isInteger(maxTokens) || maxTokens <= 0) {
      throw new Error("maxTokens must be a positive finite integer");
    }
    this.maxTokens = maxTokens;
  }

  /** Get active structured output response format. */
  getResponseFormat(): ResponseFormatOption | undefined {
    return this.responseFormat;
  }

  /** Update or clear structured output response format for subsequent requests. */
  setResponseFormat(format: ResponseFormatOption | undefined): void {
    this.responseFormat = format;
    if (!format) {
      this.jsonSchemaUnsupported = false;
    }
  }

  /** Set or replace the StreamingBus (used by REPL after construction). */
  setStreamingBus(bus: StreamingBus | undefined): void {
    this._streamingBus = bus;
  }

  /** Set tools from the Provider interface (called by AgentLoop). */
  setTools(tools: HelmToolDef[]): void {
    this._tools = tools;
  }

  /** @deprecated Use setTools() instead — kept for backward compat. */
  set tools(tools: HelmToolDef[] | undefined) {
    this._tools = tools;
  }

  get tools(): HelmToolDef[] | undefined {
    return this._tools;
  }

  async send(
    messages: Message[],
    signal?: AbortSignal,
  ): Promise<Message> {
    if (signal?.aborted) {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    }

    const openaiMessages = helmToOpenAIMessages(messages);
    const openaiTools = helmToOpenAITools(this._tools);
    const baseParams = {
      model: this.model,
      messages: openaiMessages,
      max_tokens: this.maxTokens,
      temperature: this.temperature,
      tools: openaiTools,
      ...(this.reasoningEffort ? { reasoning_effort: this.reasoningEffort } : {}),
    };

    try {
      if (!this.stream) {
        let completion!: OpenAI.Chat.Completions.ChatCompletion;
        for (let attempt = 0; attempt < 2; attempt++) {
          const responseFormat = buildOpenAIResponseFormat(
            this.responseFormat,
            this.jsonSchemaUnsupported,
          );
          try {
            completion = await this.client.chat.completions.create(
              {
                ...baseParams,
                ...(responseFormat ? { response_format: responseFormat } : {}),
                stream: false,
              },
              {
                signal,
              },
            );
            break;
          } catch (createErr) {
            if (isAbortLikeError(createErr, signal)) {
              throw createErr;
            }
            if (
              this.responseFormat?.type === "json_schema" &&
              !this.jsonSchemaUnsupported &&
              isJsonSchemaUnsupportedError(createErr)
            ) {
              this.jsonSchemaUnsupported = true;
              continue;
            }
            throw createErr;
          }
        }

        if (signal?.aborted) {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          throw err;
        }

        const acc = createAccumulator();
        const usage = extractUsage(completion);
        if (usage) {
          acc.usage = usage;
        }

        const choice = completion.choices?.[0];
        if (choice?.finish_reason) {
          acc.finishReason = choice.finish_reason;
        }

        const msg = choice?.message;
        if (msg) {
          const msgRecord = msg as unknown as Record<string, unknown>;
          const reasoningContent =
            typeof msgRecord.reasoning_content === "string" && msgRecord.reasoning_content
              ? msgRecord.reasoning_content
              : typeof msgRecord.reasoning === "string" && msgRecord.reasoning
                ? msgRecord.reasoning
                : undefined;
          if (reasoningContent) {
            acc.reasoningContent = reasoningContent;
            this._streamingBus?.emit({ type: "thinking_delta", text: reasoningContent });
          }

          if (typeof msg.content === "string" && msg.content) {
            acc.content = msg.content;
            this.onText?.(msg.content);
            this._streamingBus?.emit({ type: "text_delta", text: msg.content });
          }

          if (Array.isArray(msg.tool_calls)) {
            for (let idx = 0; idx < msg.tool_calls.length; idx++) {
              const tc = msg.tool_calls[idx] as {
                id?: string;
                function?: { name?: string; arguments?: string };
              };
              const id = tc.id || `call_${idx}`;
              const name = tc.function?.name ?? "";
              const argsStr = tc.function?.arguments ?? "";
              acc.toolCalls.set(idx, {
                id,
                index: idx,
                name,
                arguments: argsStr,
              });
              this._streamingBus?.emit({
                type: "tool_call_delta",
                id,
                name,
                argumentsDelta: argsStr,
              });
            }
          }
        }

        const toolCalls = assembleToolCalls(acc);
        return {
          role: "assistant",
          content: acc.content,
          ...(toolCalls ? { toolCalls } : {}),
          ...(acc.reasoningContent ? { reasoningContent: acc.reasoningContent } : {}),
          ...(acc.usage ? { usage: acc.usage } : {}),
          ...(acc.finishReason ? { finishReason: acc.finishReason } : {}),
        };
      }

      let stream!: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;
      for (let attempt = 0; attempt < 3; attempt++) {
        const responseFormat = buildOpenAIResponseFormat(
          this.responseFormat,
          this.jsonSchemaUnsupported,
        );
        try {
          stream = await this.client.chat.completions.create(
            {
              ...baseParams,
              ...(responseFormat ? { response_format: responseFormat } : {}),
              stream: true,
              ...(this.includeUsage ? { stream_options: { include_usage: true } } : {}),
            },
            {
              signal,
            },
          );
          break;
        } catch (createErr) {
          if (isAbortLikeError(createErr, signal)) {
            throw createErr;
          }
          if (this.includeUsage && isStreamOptionsUnsupportedError(createErr)) {
            this.includeUsage = false;
            continue;
          }
          if (
            this.responseFormat?.type === "json_schema" &&
            !this.jsonSchemaUnsupported &&
            isJsonSchemaUnsupportedError(createErr)
          ) {
            this.jsonSchemaUnsupported = true;
            continue;
          }
          throw createErr;
        }
      }

      const acc = createAccumulator();

      for await (const chunk of stream) {
        if (signal?.aborted) {
          break;
        }

        // Capture usage & finish_reason even on final chunks without choices/delta
        const usage = extractUsage(chunk);
        if (usage) {
          acc.usage = usage;
        }

        const choice = chunk.choices?.[0];
        if (choice?.finish_reason) {
          acc.finishReason = choice.finish_reason;
        }

        const delta = choice?.delta;
        if (!delta) continue;

        if (delta.content) {
          acc.content += delta.content;
          this.onText?.(delta.content);
          this._streamingBus?.emit({ type: "text_delta", text: delta.content });
        }

        if (delta.tool_calls) {
          for (const tcDelta of delta.tool_calls) {
            const idx = tcDelta.index;
            const existing = acc.toolCalls.get(idx) ?? {
              id: "",
              index: idx,
              name: "",
              arguments: "",
            };

            if (tcDelta.id) existing.id = tcDelta.id;
            if (tcDelta.function?.name) {
              existing.name += tcDelta.function.name;
            }
            if (tcDelta.function?.arguments) {
              existing.arguments += tcDelta.function.arguments;
            }

            acc.toolCalls.set(idx, existing);

            this._streamingBus?.emit({
              type: "tool_call_delta",
              id: existing.id || `call_${existing.index}`,
              name: existing.name,
              argumentsDelta: tcDelta.function?.arguments ?? "",
            });
          }
        }

        const deltaRecord = delta as Record<string, unknown>;
        const reasoningContent =
          typeof deltaRecord.reasoning_content === "string" && deltaRecord.reasoning_content
            ? deltaRecord.reasoning_content
            : typeof deltaRecord.reasoning === "string" && deltaRecord.reasoning
              ? deltaRecord.reasoning
              : undefined;
        if (reasoningContent) {
          acc.reasoningContent += reasoningContent;
          this._streamingBus?.emit({ type: "thinking_delta", text: reasoningContent });
        }
      }

      if (signal?.aborted) {
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        throw err;
      }

      const toolCalls = assembleToolCalls(acc);

      return {
        role: "assistant",
        content: acc.content,
        ...(toolCalls ? { toolCalls } : {}),
        ...(acc.reasoningContent ? { reasoningContent: acc.reasoningContent } : {}),
        ...(acc.usage ? { usage: acc.usage } : {}),
        ...(acc.finishReason ? { finishReason: acc.finishReason } : {}),
      };
    } catch (err) {
      if (isAbortLikeError(err, signal)) {
        const abortErr = new Error(
          err instanceof Error ? err.message : "The operation was aborted",
        );
        abortErr.name = "AbortError";
        throw abortErr;
      }

      throw classifyOpenAIError(err);
    }
  }
}
