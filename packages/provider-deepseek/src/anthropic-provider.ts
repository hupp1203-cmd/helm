import type { Message, ToolCall, TokenUsageSummary, StreamingBus } from "@helm/core";
import { HelmError, isContextLengthError, providerError } from "@helm/core";
import { normalizeModelId } from "./openai-compatible-provider.js";
import type { ResponseFormatOption } from "./json-schema.js";
import type { ConfigurableProvider } from "./presets.js";

// ── Types ──────────────────────────────────────────────────────────────────

export type AnthropicAuthStyle = "x-api-key" | "bearer" | "auto";

export interface AnthropicCacheControl {
  type: "ephemeral";
}

export type AnthropicContentBlock =
  | { type: "text"; text: string; cache_control?: AnthropicCacheControl }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

export interface AnthropicSystemBlock {
  type: "text";
  text: string;
  cache_control?: AnthropicCacheControl;
}

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
}

export interface AnthropicToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  cache_control?: AnthropicCacheControl;
}

export interface ConvertedAnthropicMessages {
  system?: string | AnthropicSystemBlock[];
  messages: AnthropicMessage[];
}

export interface AnthropicProviderOptions {
  /** API key or bearer token (caller responsibility — read from env). */
  apiKey: string;
  /** Model name. Default: "claude-sonnet-4". */
  model?: string;
  /** Base URL for the Anthropic Messages API endpoint. Default: "https://api.anthropic.com". */
  baseURL?: string;
  /** Max tokens for the completion. Default: 16384. */
  maxTokens?: number;
  /** Optional sampling temperature. Omitted from request body when undefined. */
  temperature?: number;
  /** Optional request timeout in ms. */
  timeout?: number;
  /** Default HTTP headers merged into every request. */
  defaultHeaders?: Record<string, string>;
  /** Anthropic API version header (`anthropic-version`). Default: "2023-06-01". */
  anthropicVersion?: string;
  /**
   * Authentication header style. Default: "auto".
   * - "auto": uses "bearer" (`Authorization: Bearer <key>`) for `tcloudbasegateway.com` URLs,
   *   and "x-api-key" (`x-api-key: <key>`) otherwise.
   * - "bearer": always sends `Authorization: Bearer <key>`.
   * - "x-api-key": always sends `x-api-key: <key>`.
   */
  authStyle?: AnthropicAuthStyle;
  /**
   * Enable Anthropic ephemeral prompt caching. Default: false.
   * When true, adds `cache_control: { type: "ephemeral" }` on the system block and last tool.
   */
  promptCaching?: boolean;
  /**
   * Optional extended thinking budget in tokens. When set, sends
   * `thinking: { type: "enabled", budget_tokens }`.
   */
  thinkingBudgetTokens?: number;
  /** Optional structured output format (`json_object` or `json_schema`). */
  responseFormat?: ResponseFormatOption;
  /** Streaming text callback invoked for each text delta. */
  onText?: (text: string) => void;
  /** StreamingBus for emitting text_delta, thinking_delta, and tool_call_delta events. */
  streamingBus?: StreamingBus;
  /** Optional fetch implementation override (for testing). Defaults to `globalThis.fetch`. */
  fetchFn?: typeof fetch;
}

interface HelmToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const DEFAULT_MODEL = "claude-sonnet-4";
const DEFAULT_BASE_URL = "https://api.anthropic.com";
const DEFAULT_MAX_TOKENS = 16384;
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";

// ── URL & auth helpers ─────────────────────────────────────────────────────

/**
 * Normalize an Anthropic Messages API base URL to the full `/messages` endpoint:
 * - Strips trailing slashes first.
 * - If already ending in `/messages`, returns as-is.
 * - If ending in `/v1`, appends `/messages`.
 * - Otherwise (e.g. `https://api.anthropic.com` or `.../v1/ai/cloudbase`), appends `/v1/messages`.
 */
export function normalizeAnthropicURL(baseURL: string): string {
  const trimmed = baseURL.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/messages")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/messages`;
  }
  return `${trimmed}/v1/messages`;
}

function resolveAuthStyle(authStyle: AnthropicAuthStyle, baseURL: string): "x-api-key" | "bearer" {
  if (authStyle === "bearer" || authStyle === "x-api-key") {
    return authStyle;
  }
  try {
    const host = new URL(baseURL).hostname.toLowerCase();
    if (host === "tcloudbasegateway.com" || host.endsWith(".tcloudbasegateway.com")) {
      return "bearer";
    }
    return "x-api-key";
  } catch {
    return baseURL.toLowerCase().includes("tcloudbasegateway.com") ? "bearer" : "x-api-key";
  }
}

// ── Message & tool conversion: Helm → Anthropic ───────────────────────────

/**
 * Convert Helm messages into Anthropic Messages API `{ system?, messages }`.
 * - Extracts all `system` messages into the top-level `system` string (or cached block array when `promptCaching` is true).
 * - Merges consecutive `tool` messages into a single `user` message containing `tool_result` blocks.
 * - Converts `assistant` messages: emits `thinking` block first if both `reasoningContent` and `thinkingSignature`
 *   are present, then `text` block if non-empty, then `tool_use` blocks for `toolCalls`.
 */
export function helmToAnthropicMessages(
  messages: Message[],
  options?: { promptCaching?: boolean },
): ConvertedAnthropicMessages {
  const systemParts: string[] = [];
  const anthropicMessages: AnthropicMessage[] = [];

  for (const msg of messages) {
    switch (msg.role) {
      case "system": {
        if (msg.content) {
          systemParts.push(msg.content);
        }
        break;
      }

      case "user": {
        const prev = anthropicMessages[anthropicMessages.length - 1];
        if (prev && prev.role === "user") {
          if (typeof prev.content === "string") {
            const blocks: AnthropicContentBlock[] = [];
            if (prev.content) blocks.push({ type: "text", text: prev.content });
            blocks.push({ type: "text", text: msg.content });
            prev.content = blocks;
          } else {
            prev.content.push({ type: "text", text: msg.content });
          }
        } else {
          anthropicMessages.push({ role: "user", content: msg.content });
        }
        break;
      }

      case "tool": {
        const toolResultBlock: AnthropicContentBlock = {
          type: "tool_result",
          tool_use_id: msg.toolCallId,
          content: msg.content,
          ...(msg.content.startsWith("Error:") ? { is_error: true } : {}),
        };
        const prev = anthropicMessages[anthropicMessages.length - 1];
        if (prev && prev.role === "user") {
          if (typeof prev.content === "string") {
            const blocks: AnthropicContentBlock[] = [];
            if (prev.content) blocks.push({ type: "text", text: prev.content });
            blocks.push(toolResultBlock);
            prev.content = blocks;
          } else {
            prev.content.push(toolResultBlock);
          }
        } else {
          anthropicMessages.push({
            role: "user",
            content: [toolResultBlock],
          });
        }
        break;
      }

      case "assistant": {
        const blocks: AnthropicContentBlock[] = [];
        if (msg.reasoningContent && msg.thinkingSignature) {
          blocks.push({
            type: "thinking",
            thinking: msg.reasoningContent,
            signature: msg.thinkingSignature,
          });
        }
        if (msg.content) {
          blocks.push({
            type: "text",
            text: msg.content,
          });
        }
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          for (const tc of msg.toolCalls) {
            blocks.push({
              type: "tool_use",
              id: tc.id,
              name: tc.name,
              input: tc.args,
            });
          }
        }

        const prev = anthropicMessages[anthropicMessages.length - 1];
        if (prev && prev.role === "assistant") {
          if (typeof prev.content === "string") {
            const merged: AnthropicContentBlock[] = [];
            if (prev.content) merged.push({ type: "text", text: prev.content });
            merged.push(...blocks);
            prev.content = merged.length > 0 ? merged : "";
          } else {
            prev.content.push(...blocks);
          }
        } else {
          anthropicMessages.push({
            role: "assistant",
            content: blocks.length > 0 ? blocks : "",
          });
        }
        break;
      }

      default: {
        const unknownMsg = msg as unknown as { role: string; content: string };
        anthropicMessages.push({
          role: unknownMsg.role === "assistant" ? "assistant" : "user",
          content: unknownMsg.content ?? "",
        });
        break;
      }
    }
  }

  const combinedSystem = systemParts.join("\n\n");
  let system: string | AnthropicSystemBlock[] | undefined;
  if (combinedSystem) {
    system = options?.promptCaching
      ? [
          {
            type: "text",
            text: combinedSystem,
            cache_control: { type: "ephemeral" },
          },
        ]
      : combinedSystem;
  }

  return {
    ...(system !== undefined ? { system } : {}),
    messages: anthropicMessages,
  };
}

function helmToAnthropicTools(
  tools?: HelmToolDef[],
  promptCaching?: boolean,
): AnthropicToolDef[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t, index) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
    ...(promptCaching && index === tools.length - 1
      ? { cache_control: { type: "ephemeral" as const } }
      : {}),
  }));
}

// ── SSE parsing & stream accumulation ──────────────────────────────────────

interface SseEvent {
  event: string;
  data: string;
}

type ContentBlockState =
  | { type: "text" }
  | { type: "thinking"; signature: string }
  | {
      type: "tool_use";
      index: number;
      id: string;
      name: string;
      inputJson: string;
      initialInput?: Record<string, unknown>;
    };

interface RawAnthropicUsage {
  hasUsage: boolean;
  rawInputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  thinkingTokens?: number;
}

interface AnthropicAccumulator {
  content: string;
  reasoningContent: string;
  thinkingSignature: string;
  blocks: Map<number, ContentBlockState>;
  finishReason?: string;
  usage: RawAnthropicUsage;
}

function createAnthropicAccumulator(): AnthropicAccumulator {
  return {
    content: "",
    reasoningContent: "",
    thinkingSignature: "",
    blocks: new Map(),
    usage: { hasUsage: false },
  };
}

function mapStopReason(stopReason: string | null | undefined): string | undefined {
  if (!stopReason) return undefined;
  switch (stopReason) {
    case "max_tokens":
      return "length";
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "tool_use":
      return "tool_calls";
    default:
      return stopReason;
  }
}

function mergeAnthropicUsage(target: RawAnthropicUsage, rawUsage: unknown): void {
  if (typeof rawUsage !== "object" || rawUsage === null) return;
  const u = rawUsage as Record<string, unknown>;
  let found = false;

  if (typeof u.input_tokens === "number" && Number.isFinite(u.input_tokens)) {
    target.rawInputTokens = u.input_tokens;
    found = true;
  }
  if (typeof u.output_tokens === "number" && Number.isFinite(u.output_tokens)) {
    target.outputTokens = u.output_tokens;
    found = true;
  }
  if (
    typeof u.cache_read_input_tokens === "number" &&
    Number.isFinite(u.cache_read_input_tokens)
  ) {
    target.cacheReadTokens = u.cache_read_input_tokens;
    found = true;
  }
  if (
    typeof u.cache_creation_input_tokens === "number" &&
    Number.isFinite(u.cache_creation_input_tokens)
  ) {
    target.cacheCreationTokens = u.cache_creation_input_tokens;
    found = true;
  }

  const outputDetails =
    typeof u.output_tokens_details === "object" && u.output_tokens_details !== null
      ? (u.output_tokens_details as Record<string, unknown>)
      : undefined;
  if (
    typeof outputDetails?.thinking_tokens === "number" &&
    Number.isFinite(outputDetails.thinking_tokens)
  ) {
    target.thinkingTokens = outputDetails.thinking_tokens;
    found = true;
  }

  if (found) {
    target.hasUsage = true;
  }
}

function finalizeUsage(raw: RawAnthropicUsage): TokenUsageSummary | undefined {
  if (!raw.hasUsage) return undefined;
  const totalInput =
    (raw.rawInputTokens ?? 0) +
    (raw.cacheReadTokens ?? 0) +
    (raw.cacheCreationTokens ?? 0);

  return {
    inputTokens: totalInput,
    outputTokens: raw.outputTokens ?? 0,
    ...(raw.cacheReadTokens !== undefined ? { cachedTokens: raw.cacheReadTokens } : {}),
    ...(raw.cacheCreationTokens !== undefined
      ? { cacheCreationTokens: raw.cacheCreationTokens }
      : {}),
    ...(raw.thinkingTokens !== undefined ? { reasoningTokens: raw.thinkingTokens } : {}),
  };
}

function assembleAnthropicToolCalls(acc: AnthropicAccumulator): ToolCall[] | undefined {
  const toolBlocks: Array<Extract<ContentBlockState, { type: "tool_use" }>> = [];
  for (const block of acc.blocks.values()) {
    if (block.type === "tool_use") {
      toolBlocks.push(block);
    }
  }
  if (toolBlocks.length === 0) return undefined;

  toolBlocks.sort((a, b) => a.index - b.index);
  const calls: ToolCall[] = [];
  for (const tb of toolBlocks) {
    let args: Record<string, unknown> = {};
    const trimmed = tb.inputJson.trim();
    if (trimmed.length > 0) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        } else {
          args = {
            __parseError: "Invalid JSON arguments",
            __rawArguments: tb.inputJson,
          };
        }
      } catch {
        args = {
          __parseError: "Invalid JSON arguments",
          __rawArguments: tb.inputJson,
        };
      }
    } else if (tb.initialInput) {
      args = tb.initialInput;
    }

    calls.push({
      id: tb.id || `toolu_${tb.index}`,
      name: tb.name,
      args,
    });
  }
  return calls.length > 0 ? calls : undefined;
}

/**
 * Incremental SSE reader for a `ReadableStream<Uint8Array>`.
 * Handles arbitrary UTF-8 chunk boundaries, CRLF/LF line endings, comments,
 * multi-line `data:` fields, and EOF flush.
 */
async function readSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: SseEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");

  let lineBuffer = "";
  let currentEvent = "";
  let dataLines: string[] = [];

  const dispatchIfPending = (): void => {
    if (dataLines.length > 0 || currentEvent.length > 0) {
      const evt: SseEvent = {
        event: currentEvent,
        data: dataLines.join("\n"),
      };
      currentEvent = "";
      dataLines = [];
      if (evt.data.length > 0 || evt.event === "error") {
        onEvent(evt);
      }
    }
  };

  const processLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      dispatchIfPending();
      return;
    }
    if (line.startsWith(":")) {
      // SSE comment / keep-alive
      return;
    }
    const colonIdx = line.indexOf(":");
    let field: string;
    let value: string;
    if (colonIdx === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colonIdx);
      value = line.slice(colonIdx + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
    }
    if (field === "event") {
      currentEvent = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  };

  const drainLines = (text: string): void => {
    lineBuffer += text;
    let newlineIdx = lineBuffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = lineBuffer.slice(0, newlineIdx);
      lineBuffer = lineBuffer.slice(newlineIdx + 1);
      processLine(line);
      newlineIdx = lineBuffer.indexOf("\n");
    }
  };

  let completed = false;
  try {
    while (true) {
      if (signal?.aborted) {
        break;
      }
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        drainLines(decoder.decode(value, { stream: true }));
      }
    }

    if (!signal?.aborted) {
      const tail = decoder.decode();
      if (tail) {
        drainLines(tail);
      }
      if (lineBuffer.length > 0) {
        processLine(lineBuffer);
        lineBuffer = "";
      }
      dispatchIfPending();
      completed = true;
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

// ── Error classification ───────────────────────────────────────────────────

function extractHttpErrorMessage(bodyText: string, status: number, statusText: string): string {
  const trimmed = bodyText.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const nested =
        typeof parsed.error === "object" && parsed.error !== null
          ? (parsed.error as Record<string, unknown>)
          : undefined;
      if (typeof nested?.message === "string" && nested.message.trim()) {
        return nested.message.trim();
      }
      if (typeof parsed.message === "string" && parsed.message.trim()) {
        return parsed.message.trim();
      }
    } catch {
      // Plain text error body
    }
    return trimmed;
  }
  return statusText || `HTTP ${status}`;
}

function classifyHttpStatusError(status: number, message: string): HelmError {
  if (status === 401 || status === 403) {
    return providerError("auth_failure", `Authentication failed (${status}): ${message}`, status);
  }
  if (status === 408) {
    return providerError("timeout", `Request timeout (408): ${message}`, 408);
  }
  if (status === 429) {
    return providerError("rate_limit", `Rate limited (429): ${message}`, 429);
  }
  if ((status === 400 || status === 413 || status === 422) && isContextLengthError(message)) {
    return providerError("context_overflow", `Context overflow (${status}): ${message}`, status);
  }
  if (status >= 500) {
    return providerError("server_error", `Server error (${status}): ${message}`, status);
  }
  return providerError("unknown", `Request failed (${status}): ${message}`, status);
}

function classifySseErrorEvent(payload: Record<string, unknown>, rawData: string): HelmError {
  const nested =
    typeof payload.error === "object" && payload.error !== null
      ? (payload.error as Record<string, unknown>)
      : undefined;
  const errType =
    typeof nested?.type === "string"
      ? nested.type
      : typeof payload.error_type === "string"
        ? payload.error_type
        : "api_error";
  const errMsg =
    typeof nested?.message === "string" && nested.message.trim()
      ? nested.message.trim()
      : typeof payload.message === "string" && payload.message.trim()
        ? payload.message.trim()
        : rawData || errType;

  switch (errType) {
    case "authentication_error":
      return providerError("auth_failure", `Authentication failed (401): ${errMsg}`, 401);
    case "permission_error":
      return providerError("auth_failure", `Authentication failed (403): ${errMsg}`, 403);
    case "rate_limit_error":
      return providerError("rate_limit", `Rate limited (429): ${errMsg}`, 429);
    case "overloaded_error":
      return providerError("server_error", `Server overloaded (529): ${errMsg}`, 529);
    case "api_error":
      return providerError("server_error", `Server error (500): ${errMsg}`, 500);
    case "timeout_error":
      return providerError("timeout", `Request timeout (408): ${errMsg}`, 408);
    case "invalid_request_error":
      if (isContextLengthError(errMsg)) {
        return providerError("context_overflow", `Context overflow (400): ${errMsg}`, 400);
      }
      return providerError("unknown", `Invalid request (400): ${errMsg}`, 400);
    case "not_found_error":
      return providerError("unknown", `Not found (404): ${errMsg}`, 404);
    default:
      if (isContextLengthError(errMsg)) {
        return providerError("context_overflow", `Context overflow (${errType}): ${errMsg}`);
      }
      return providerError("unknown", `Anthropic stream error (${errType}): ${errMsg}`);
  }
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const rec = err as Record<string, unknown>;
  if (typeof rec.code === "string") return rec.code;
  if (typeof rec.cause === "object" && rec.cause !== null) {
    const causeCode = (rec.cause as Record<string, unknown>).code;
    if (typeof causeCode === "string") return causeCode;
  }
  return undefined;
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null) {
    const msg = (err as Record<string, unknown>).message;
    if (typeof msg === "string") return msg;
  }
  return String(err);
}

const TIMEOUT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT",
]);

function classifyFetchError(err: unknown): HelmError {
  if (err instanceof HelmError) {
    return err;
  }

  const code = getErrorCode(err);
  const name = err instanceof Error ? err.name : "";

  if (name === "TimeoutError" || (code && TIMEOUT_ERROR_CODES.has(code))) {
    return providerError("timeout", `Request timeout: ${getErrorMessage(err)}`, undefined, err);
  }

  if (
    err instanceof TypeError ||
    name === "NetworkError" ||
    name === "ConnectionError" ||
    (code && NETWORK_ERROR_CODES.has(code))
  ) {
    return providerError("network", `Network error: ${getErrorMessage(err)}`, undefined, err);
  }

  if (typeof err === "object" && err !== null) {
    const status = (err as Record<string, unknown>).status;
    if (typeof status === "number" && Number.isFinite(status)) {
      return classifyHttpStatusError(status, getErrorMessage(err));
    }
  }

  return providerError("unknown", `Unexpected error: ${getErrorMessage(err)}`, undefined, err);
}

function createAbortError(message = "The operation was aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function buildAnthropicResponseFormatInstruction(fmt: ResponseFormatOption): string {
  if (fmt.type === "json_object") {
    return "Respond ONLY with a valid JSON object. Do not include markdown fences, explanations, or any text outside the JSON.";
  }
  return `Respond ONLY with valid JSON conforming to the schema "${fmt.name}". Do not include markdown fences, explanations, or any text outside the JSON.\nJSON Schema:\n${JSON.stringify(fmt.schema)}`;
}

// ── Provider ───────────────────────────────────────────────────────────────

export class AnthropicProvider implements ConfigurableProvider {
  private apiKey: string;
  private model: string;
  private rawModel: string;
  private contextWindowHint?: number;
  private baseURL: string;
  private endpointURL: string;
  private maxTokens: number;
  private temperature?: number;
  private timeout?: number;
  private defaultHeaders?: Record<string, string>;
  private anthropicVersion: string;
  private authStyle: AnthropicAuthStyle;
  private promptCaching: boolean;
  private thinkingBudgetTokens?: number;
  private responseFormat?: ResponseFormatOption;
  private onText?: (text: string) => void;
  private _streamingBus?: StreamingBus;
  private fetchFn: typeof fetch;
  private _tools?: HelmToolDef[];

  constructor(options: AnthropicProviderOptions) {
    this.apiKey = options.apiKey;
    const normalized = normalizeModelId(options.model ?? DEFAULT_MODEL);
    this.model = normalized.apiModel || DEFAULT_MODEL;
    this.rawModel = normalized.rawModel || DEFAULT_MODEL;
    this.contextWindowHint = normalized.contextWindowHint;

    this.baseURL = options.baseURL ?? DEFAULT_BASE_URL;
    this.endpointURL = normalizeAnthropicURL(this.baseURL);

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

    if (options.thinkingBudgetTokens !== undefined) {
      if (
        !Number.isFinite(options.thinkingBudgetTokens) ||
        !Number.isInteger(options.thinkingBudgetTokens) ||
        options.thinkingBudgetTokens <= 0
      ) {
        throw new Error("thinkingBudgetTokens must be a positive finite integer");
      }
      this.thinkingBudgetTokens = options.thinkingBudgetTokens;
    }

    if (options.timeout !== undefined) {
      if (!Number.isFinite(options.timeout) || options.timeout <= 0) {
        throw new Error("timeout must be a positive finite number");
      }
      this.timeout = options.timeout;
    }

    this.temperature = options.temperature;
    this.defaultHeaders = options.defaultHeaders;
    this.anthropicVersion = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    this.authStyle = options.authStyle ?? "auto";
    this.promptCaching = options.promptCaching ?? false;
    this.responseFormat = options.responseFormat;
    this.onText = options.onText;
    this._streamingBus = options.streamingBus;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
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
  }

  /** Get whether ephemeral prompt caching is enabled. */
  getPromptCaching(): boolean {
    return this.promptCaching;
  }

  /** Enable or disable ephemeral prompt caching for subsequent requests. */
  setPromptCaching(enabled: boolean): void {
    this.promptCaching = enabled;
  }

  /** Set or replace the StreamingBus (used by REPL after construction). */
  setStreamingBus(bus: StreamingBus | undefined): void {
    this._streamingBus = bus;
  }

  /** Set tools from the Provider interface (called by AgentLoop). */
  setTools(tools: HelmToolDef[]): void {
    this._tools = tools;
  }

  get tools(): HelmToolDef[] | undefined {
    return this._tools;
  }

  set tools(tools: HelmToolDef[] | undefined) {
    this._tools = tools;
  }

  private buildHeaders(): Record<string, string> {
    const resolvedAuth = resolveAuthStyle(this.authStyle, this.baseURL);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
      "anthropic-version": this.anthropicVersion,
    };

    if (resolvedAuth === "bearer") {
      headers["Authorization"] = `Bearer ${this.apiKey}`;
    } else {
      headers["x-api-key"] = this.apiKey;
    }

    if (this.defaultHeaders) {
      for (const [k, v] of Object.entries(this.defaultHeaders)) {
        const lower = k.toLowerCase();
        for (const existingKey of Object.keys(headers)) {
          if (existingKey.toLowerCase() === lower && existingKey !== k) {
            delete headers[existingKey];
          }
        }
        headers[k] = v;
      }
    }

    return headers;
  }

  private handleSseEvent(evt: SseEvent, acc: AnthropicAccumulator): void {
    const trimmedData = evt.data.trim();
    if (trimmedData === "[DONE]") {
      return;
    }
    if (!trimmedData) {
      if (evt.event === "error") {
        throw providerError("unknown", "Anthropic stream error");
      }
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(trimmedData);
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        if (evt.event === "error") {
          throw providerError("unknown", `Anthropic stream error: ${trimmedData}`);
        }
        return;
      }
      parsed = raw as Record<string, unknown>;
    } catch (parseErr) {
      if (parseErr instanceof HelmError) throw parseErr;
      if (evt.event === "error") {
        throw providerError("unknown", `Anthropic stream error: ${trimmedData}`);
      }
      return;
    }

    const eventType =
      (typeof parsed.type === "string" && parsed.type) || evt.event;

    switch (eventType) {
      case "message_start": {
        const messageObj =
          typeof parsed.message === "object" && parsed.message !== null
            ? (parsed.message as Record<string, unknown>)
            : undefined;
        if (messageObj?.usage) {
          mergeAnthropicUsage(acc.usage, messageObj.usage);
        }
        break;
      }

      case "content_block_start": {
        const index = typeof parsed.index === "number" ? parsed.index : acc.blocks.size;
        const cb =
          typeof parsed.content_block === "object" && parsed.content_block !== null
            ? (parsed.content_block as Record<string, unknown>)
            : undefined;
        if (!cb) break;

        if (cb.type === "text") {
          acc.blocks.set(index, { type: "text" });
          if (typeof cb.text === "string" && cb.text.length > 0) {
            acc.content += cb.text;
            this.onText?.(cb.text);
            this._streamingBus?.emit({ type: "text_delta", text: cb.text });
          }
        } else if (cb.type === "thinking") {
          const initialSig = typeof cb.signature === "string" ? cb.signature : "";
          acc.blocks.set(index, { type: "thinking", signature: initialSig });
          if (initialSig) {
            acc.thinkingSignature = initialSig;
          }
          if (typeof cb.thinking === "string" && cb.thinking.length > 0) {
            acc.reasoningContent += cb.thinking;
            this._streamingBus?.emit({ type: "thinking_delta", text: cb.thinking });
          }
        } else if (cb.type === "tool_use") {
          const id = typeof cb.id === "string" && cb.id ? cb.id : `toolu_${index}`;
          const name = typeof cb.name === "string" ? cb.name : "";
          const initialInput =
            typeof cb.input === "object" &&
            cb.input !== null &&
            !Array.isArray(cb.input) &&
            Object.keys(cb.input as Record<string, unknown>).length > 0
              ? (cb.input as Record<string, unknown>)
              : undefined;
          acc.blocks.set(index, {
            type: "tool_use",
            index,
            id,
            name,
            inputJson: "",
            initialInput,
          });
          this._streamingBus?.emit({
            type: "tool_call_delta",
            id,
            name,
            argumentsDelta: "",
          });
        }
        break;
      }

      case "content_block_delta": {
        const index = typeof parsed.index === "number" ? parsed.index : -1;
        const delta =
          typeof parsed.delta === "object" && parsed.delta !== null
            ? (parsed.delta as Record<string, unknown>)
            : undefined;
        if (!delta) break;

        if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
          acc.content += delta.text;
          this.onText?.(delta.text);
          this._streamingBus?.emit({ type: "text_delta", text: delta.text });
        } else if (
          delta.type === "thinking_delta" &&
          typeof delta.thinking === "string" &&
          delta.thinking
        ) {
          acc.reasoningContent += delta.thinking;
          this._streamingBus?.emit({ type: "thinking_delta", text: delta.thinking });
        } else if (
          delta.type === "signature_delta" &&
          typeof delta.signature === "string" &&
          delta.signature
        ) {
          const block = acc.blocks.get(index);
          if (block && block.type === "thinking") {
            block.signature += delta.signature;
            acc.thinkingSignature = block.signature;
          } else {
            acc.thinkingSignature += delta.signature;
          }
        } else if (
          delta.type === "input_json_delta" &&
          typeof delta.partial_json === "string"
        ) {
          const block = acc.blocks.get(index);
          if (block && block.type === "tool_use") {
            block.inputJson += delta.partial_json;
            if (delta.partial_json.length > 0) {
              this._streamingBus?.emit({
                type: "tool_call_delta",
                id: block.id,
                name: block.name,
                argumentsDelta: delta.partial_json,
              });
            }
          }
        }
        break;
      }

      case "content_block_stop": {
        // Block completion marker — final assembly happens after message_stop / stream end.
        break;
      }

      case "message_delta": {
        const delta =
          typeof parsed.delta === "object" && parsed.delta !== null
            ? (parsed.delta as Record<string, unknown>)
            : undefined;
        if (typeof delta?.stop_reason === "string" && delta.stop_reason) {
          acc.finishReason = mapStopReason(delta.stop_reason);
        }
        if (parsed.usage) {
          mergeAnthropicUsage(acc.usage, parsed.usage);
        }
        break;
      }

      case "message_stop":
      case "ping": {
        break;
      }

      case "error": {
        throw classifySseErrorEvent(parsed, trimmedData);
      }

      default: {
        if (evt.event === "error") {
          throw classifySseErrorEvent(parsed, trimmedData);
        }
        break;
      }
    }
  }

  async send(messages: Message[], signal?: AbortSignal): Promise<Message> {
    if (signal?.aborted) {
      throw createAbortError();
    }

    const { system: baseSystem, messages: anthropicMessages } = helmToAnthropicMessages(messages, {
      promptCaching: this.promptCaching,
    });
    let system = baseSystem;
    if (this.responseFormat) {
      const instruction = buildAnthropicResponseFormatInstruction(this.responseFormat);
      if (system === undefined) {
        system = this.promptCaching
          ? [{ type: "text", text: instruction, cache_control: { type: "ephemeral" } }]
          : instruction;
      } else if (typeof system === "string") {
        system = `${system}\n\n${instruction}`;
      } else if (system.length > 0) {
        const last = system[system.length - 1]!;
        system = [
          ...system.slice(0, -1),
          { ...last, text: `${last.text}\n\n${instruction}` },
        ];
      }
    }
    const anthropicTools = helmToAnthropicTools(this._tools, this.promptCaching);

    const requestBody: Record<string, unknown> = {
      model: this.model,
      max_tokens: this.maxTokens,
      messages: anthropicMessages,
      stream: true,
    };
    if (system !== undefined) {
      requestBody.system = system;
    }
    if (anthropicTools) {
      requestBody.tools = anthropicTools;
    }
    if (this.temperature !== undefined) {
      requestBody.temperature = this.temperature;
    }
    if (this.thinkingBudgetTokens !== undefined) {
      requestBody.thinking = {
        type: "enabled",
        budget_tokens: this.thinkingBudgetTokens,
      };
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let requestSignal: AbortSignal | undefined = signal;
    let onExternalAbort: (() => void) | undefined;

    if (this.timeout !== undefined) {
      const controller = new AbortController();
      requestSignal = controller.signal;
      timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeout);
      if (signal) {
        onExternalAbort = () => controller.abort();
        signal.addEventListener("abort", onExternalAbort, { once: true });
        if (signal.aborted) {
          controller.abort();
        }
      }
    }

    try {
      const response = await this.fetchFn(this.endpointURL, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify(requestBody),
        signal: requestSignal,
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        const message = extractHttpErrorMessage(bodyText, response.status, response.statusText);
        throw classifyHttpStatusError(response.status, message);
      }

      if (!response.body) {
        throw providerError(
          "unknown",
          "Empty response body from Anthropic Messages API",
          response.status,
        );
      }

      const acc = createAnthropicAccumulator();
      await readSseStream(
        response.body,
        (evt) => this.handleSseEvent(evt, acc),
        requestSignal,
      );

      if (timedOut && !signal?.aborted) {
        throw providerError("timeout", `Request timeout after ${this.timeout}ms`);
      }

      if (signal?.aborted) {
        throw createAbortError();
      }

      const toolCalls = assembleAnthropicToolCalls(acc);
      const usage = finalizeUsage(acc.usage);

      return {
        role: "assistant",
        content: acc.content,
        ...(toolCalls ? { toolCalls } : {}),
        ...(acc.reasoningContent ? { reasoningContent: acc.reasoningContent } : {}),
        ...(acc.thinkingSignature ? { thinkingSignature: acc.thinkingSignature } : {}),
        ...(acc.finishReason ? { finishReason: acc.finishReason } : {}),
        ...(usage ? { usage } : {}),
      };
    } catch (err) {
      if (timedOut && !signal?.aborted) {
        throw providerError(
          "timeout",
          `Request timeout after ${this.timeout}ms`,
          undefined,
          err,
        );
      }
      if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw createAbortError(err instanceof Error ? err.message : "The operation was aborted");
      }
      throw classifyFetchError(err);
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
      if (signal && onExternalAbort) {
        signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }
}
