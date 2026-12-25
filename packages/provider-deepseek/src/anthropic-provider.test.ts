import { describe, it, expect, vi } from "vitest";
import type { Message, StreamingEvent, ToolCall } from "@helm/core";
import { HelmError, StreamingBus } from "@helm/core";
import {
  AnthropicProvider,
  helmToAnthropicMessages,
  normalizeAnthropicURL,
  type AnthropicProviderOptions,
} from "./anthropic-provider.js";

// ── Test helpers ───────────────────────────────────────────────────────────

function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
}

function makeSseResponse(
  frames: string | string[],
  init?: { status?: number; headers?: Record<string, string> },
): Response {
  const chunks = Array.isArray(frames) ? frames : [frames];
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: init?.status ?? 200,
    headers: { "content-type": "text/event-stream", ...(init?.headers ?? {}) },
  });
}

function makeByteChunkedSseResponse(payload: string, chunkBytes: number): Response {
  const bytes = new TextEncoder().encode(payload);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkBytes) {
        controller.enqueue(bytes.slice(i, i + chunkBytes));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function makeMockFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init ?? {});
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

function makeProvider(
  fetchFn: typeof fetch,
  overrides?: Partial<AnthropicProviderOptions>,
): AnthropicProvider {
  return new AnthropicProvider({
    apiKey: "test-anthropic-key",
    fetchFn,
    ...overrides,
  });
}

function asAssistant(msg: Message): Extract<Message, { role: "assistant" }> {
  if (msg.role !== "assistant") {
    throw new Error(`Expected assistant message, got ${msg.role}`);
  }
  return msg;
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("normalizeAnthropicURL", () => {
  it("normalizes Anthropic, /v1, /messages, and CloudBase base URLs", () => {
    expect(normalizeAnthropicURL("https://api.anthropic.com")).toBe(
      "https://api.anthropic.com/v1/messages",
    );
    expect(normalizeAnthropicURL("https://api.anthropic.com/")).toBe(
      "https://api.anthropic.com/v1/messages",
    );
    expect(normalizeAnthropicURL("https://api.anthropic.com/v1")).toBe(
      "https://api.anthropic.com/v1/messages",
    );
    expect(normalizeAnthropicURL("https://api.anthropic.com/v1/")).toBe(
      "https://api.anthropic.com/v1/messages",
    );
    expect(normalizeAnthropicURL("https://api.anthropic.com/v1/messages")).toBe(
      "https://api.anthropic.com/v1/messages",
    );
    expect(normalizeAnthropicURL("https://api.anthropic.com/v1/messages/")).toBe(
      "https://api.anthropic.com/v1/messages",
    );
    expect(
      normalizeAnthropicURL("https://env1.api.tcloudbasegateway.com/v1/ai/cloudbase"),
    ).toBe("https://env1.api.tcloudbasegateway.com/v1/ai/cloudbase/v1/messages");
    expect(
      normalizeAnthropicURL("https://env1.api.tcloudbasegateway.com/v1/ai/cloudbase/"),
    ).toBe("https://env1.api.tcloudbasegateway.com/v1/ai/cloudbase/v1/messages");
    expect(
      normalizeAnthropicURL("https://env1.api.tcloudbasegateway.com/v1/ai/cloudbase/v1"),
    ).toBe("https://env1.api.tcloudbasegateway.com/v1/ai/cloudbase/v1/messages");
    expect(
      normalizeAnthropicURL(
        "https://env1.api.tcloudbasegateway.com/v1/ai/cloudbase/v1/messages",
      ),
    ).toBe("https://env1.api.tcloudbasegateway.com/v1/ai/cloudbase/v1/messages");
    expect(normalizeAnthropicURL("https://proxy.example.com/custom-v1")).toBe(
      "https://proxy.example.com/custom-v1/v1/messages",
    );
  });
});

describe("helmToAnthropicMessages", () => {
  it("extracts leading and mid-conversation system messages into top-level system", () => {
    const converted = helmToAnthropicMessages([
      { role: "system", content: "You are Helm." },
      { role: "user", content: "Hello" },
      { role: "system", content: "Always be concise." },
      { role: "assistant", content: "Hi!" },
    ]);

    expect(converted.system).toBe("You are Helm.\n\nAlways be concise.");
    expect(converted.messages).toEqual([
      { role: "user", content: "Hello" },
      { role: "assistant", content: [{ type: "text", text: "Hi!" }] },
    ]);
  });

  it("omits system when no non-empty system messages exist", () => {
    const converted = helmToAnthropicMessages([
      { role: "user", content: "Ping" },
    ]);
    expect("system" in converted).toBe(false);
    expect(converted.messages).toEqual([{ role: "user", content: "Ping" }]);
  });

  it("wraps system in cached block when promptCaching is enabled", () => {
    const converted = helmToAnthropicMessages(
      [
        { role: "system", content: "System instructions" },
        { role: "user", content: "Hi" },
      ],
      { promptCaching: true },
    );
    expect(converted.system).toEqual([
      {
        type: "text",
        text: "System instructions",
        cache_control: { type: "ephemeral" },
      },
    ]);
  });

  it("merges consecutive tool messages into a single user message with tool_result blocks and is_error detection", () => {
    const converted = helmToAnthropicMessages([
      { role: "user", content: "Read two files" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "toolu_1", name: "read", args: { filePath: "a.ts" } },
          { id: "toolu_2", name: "read", args: { filePath: "missing.ts" } },
        ],
      },
      { role: "tool", toolCallId: "toolu_1", content: "file content a" },
      { role: "tool", toolCallId: "toolu_2", content: "Error: file not found" },
    ]);

    expect(converted.messages).toEqual([
      { role: "user", content: "Read two files" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_1", name: "read", input: { filePath: "a.ts" } },
          { type: "tool_use", id: "toolu_2", name: "read", input: { filePath: "missing.ts" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "file content a" },
          {
            type: "tool_result",
            tool_use_id: "toolu_2",
            content: "Error: file not found",
            is_error: true,
          },
        ],
      },
    ]);
  });

  it("merges trailing user message after tool results to preserve role alternation", () => {
    const converted = helmToAnthropicMessages([
      { role: "user", content: "Run tool" },
      {
        role: "assistant",
        content: "Running...",
        toolCalls: [{ id: "toolu_1", name: "ls", args: {} }],
      },
      { role: "tool", toolCallId: "toolu_1", content: "index.ts" },
      { role: "user", content: "Also check tests" },
    ]);

    expect(converted.messages).toHaveLength(3);
    expect(converted.messages[2]).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: "index.ts" },
        { type: "text", text: "Also check tests" },
      ],
    });
  });

  it("emits thinking block first only when both reasoningContent and thinkingSignature exist", () => {
    const withSignature = helmToAnthropicMessages([
      { role: "user", content: "Solve" },
      {
        role: "assistant",
        content: "The answer is 42.",
        reasoningContent: "Step 1: compute 6*7",
        thinkingSignature: "sig_xyz123",
        toolCalls: [{ id: "toolu_9", name: "write", args: { path: "ans.txt" } }],
      },
    ]);

    expect(withSignature.messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Step 1: compute 6*7", signature: "sig_xyz123" },
        { type: "text", text: "The answer is 42." },
        { type: "tool_use", id: "toolu_9", name: "write", input: { path: "ans.txt" } },
      ],
    });

    const withoutSignature = helmToAnthropicMessages([
      { role: "user", content: "Solve" },
      {
        role: "assistant",
        content: "The answer is 42.",
        reasoningContent: "Unsigned reasoning from another model",
      },
    ]);

    expect(withoutSignature.messages[1]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "The answer is 42." }],
    });
  });
});

describe("AnthropicProvider", () => {
  describe("headers, auth styles, and request payload", () => {
    it("uses x-api-key by default for api.anthropic.com and bearer automatically for tcloudbasegateway.com", async () => {
      const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
      const fetchFn = makeMockFetch((url, init) => {
        calls.push({
          url,
          headers: init.headers as Record<string, string>,
          body: JSON.parse(String(init.body)),
        });
        return makeSseResponse([
          sseFrame("message_start", { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } }),
          sseFrame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
          sseFrame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } }),
          sseFrame("content_block_stop", { type: "content_block_stop", index: 0 }),
          sseFrame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
          sseFrame("message_stop", { type: "message_stop" }),
        ]);
      });

      const anthropic = makeProvider(fetchFn);
      await anthropic.send([{ role: "user", content: "hi" }]);

      expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
      expect(calls[0]!.headers["x-api-key"]).toBe("test-anthropic-key");
      expect(calls[0]!.headers["Authorization"]).toBeUndefined();
      expect(calls[0]!.headers["anthropic-version"]).toBe("2023-06-01");
      expect(calls[0]!.body.model).toBe("claude-sonnet-4");
      expect(calls[0]!.body.max_tokens).toBe(16384);
      expect(calls[0]!.body.stream).toBe(true);
      expect(calls[0]!.body.temperature).toBeUndefined();

      const cloudbase = makeProvider(fetchFn, {
        apiKey: "cb-bearer-token",
        baseURL: "https://env-abc.api.tcloudbasegateway.com/v1/ai/cloudbase",
        model: "hy4-flash[1m]",
      });
      await cloudbase.send([{ role: "user", content: "hi" }]);

      expect(calls[1]!.url).toBe(
        "https://env-abc.api.tcloudbasegateway.com/v1/ai/cloudbase/v1/messages",
      );
      expect(calls[1]!.headers["Authorization"]).toBe("Bearer cb-bearer-token");
      expect(calls[1]!.headers["x-api-key"]).toBeUndefined();
      expect(calls[1]!.headers["anthropic-version"]).toBe("2023-06-01");
      expect(calls[1]!.body.model).toBe("hy4-flash");
      expect(cloudbase.getModel()).toBe("hy4-flash");
      expect(cloudbase.getRawModel()).toBe("hy4-flash[1m]");
      expect(cloudbase.getContextWindowHint()).toBe(1_000_000);
    });

    it("honors explicit authStyle, custom anthropicVersion, defaultHeaders, temperature, thinkingBudgetTokens, and promptCaching", async () => {
      let capturedHeaders: Record<string, string> = {};
      let capturedBody: Record<string, unknown> = {};
      const fetchFn = makeMockFetch((_url, init) => {
        capturedHeaders = init.headers as Record<string, string>;
        capturedBody = JSON.parse(String(init.body));
        return makeSseResponse([
          sseFrame("message_stop", { type: "message_stop" }),
        ]);
      });

      const provider = makeProvider(fetchFn, {
        baseURL: "https://custom.gateway.example/v1",
        authStyle: "bearer",
        anthropicVersion: "2024-01-01",
        defaultHeaders: { "X-Custom": "1", "Content-Type": "application/json" },
        temperature: 0.3,
        thinkingBudgetTokens: 2048,
        promptCaching: true,
        maxTokens: 8192,
      });
      provider.setTools([
        {
          name: "read",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
        {
          name: "ls",
          description: "List dir",
          parameters: { type: "object", properties: {} },
        },
      ]);

      await provider.send([
        { role: "system", content: "You are a coder." },
        { role: "user", content: "Inspect repo" },
      ]);

      expect(capturedHeaders["Authorization"]).toBe("Bearer test-anthropic-key");
      expect(capturedHeaders["anthropic-version"]).toBe("2024-01-01");
      expect(capturedHeaders["X-Custom"]).toBe("1");
      // Case-insensitive merge avoids duplicate content-type keys
      expect(
        Object.keys(capturedHeaders).filter((k) => k.toLowerCase() === "content-type"),
      ).toHaveLength(1);

      expect(capturedBody.max_tokens).toBe(8192);
      expect(capturedBody.temperature).toBe(0.3);
      expect(capturedBody.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
      expect(capturedBody.system).toEqual([
        {
          type: "text",
          text: "You are a coder.",
          cache_control: { type: "ephemeral" },
        },
      ]);
      expect(capturedBody.tools).toEqual([
        {
          name: "read",
          description: "Read a file",
          input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
        {
          name: "ls",
          description: "List dir",
          input_schema: { type: "object", properties: {} },
          cache_control: { type: "ephemeral" },
        },
      ]);
    });
  });

  describe("SSE streaming, thinking, tool calls, stop_reason, and usage", () => {
    it("parses thinking + signature + text + parallel tool_use blocks and emits StreamingBus events", async () => {
      const ssePayload = [
        sseFrame("message_start", {
          type: "message_start",
          message: {
            id: "msg_1",
            role: "assistant",
            usage: {
              input_tokens: 120,
              cache_read_input_tokens: 800,
              cache_creation_input_tokens: 200,
              output_tokens: 1,
            },
          },
        }),
        ": keep-alive comment\n\n",
        sseFrame("ping", { type: "ping" }),
        sseFrame("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        }),
        sseFrame("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Let me " },
        }),
        sseFrame("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "check both files." },
        }),
        sseFrame("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "sig_part1_" },
        }),
        sseFrame("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "part2" },
        }),
        sseFrame("content_block_stop", { type: "content_block_stop", index: 0 }),
        sseFrame("content_block_start", {
          type: "content_block_start",
          index: 1,
          content_block: { type: "text", text: "" },
        }),
        sseFrame("content_block_delta", {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Reading " },
        }),
        sseFrame("content_block_delta", {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "files now." },
        }),
        sseFrame("content_block_stop", { type: "content_block_stop", index: 1 }),
        sseFrame("content_block_start", {
          type: "content_block_start",
          index: 2,
          content_block: { type: "tool_use", id: "toolu_a", name: "read", input: {} },
        }),
        sseFrame("content_block_delta", {
          type: "content_block_delta",
          index: 2,
          delta: { type: "input_json_delta", partial_json: '{"filePath":' },
        }),
        sseFrame("content_block_delta", {
          type: "content_block_delta",
          index: 2,
          delta: { type: "input_json_delta", partial_json: '"a.ts"}' },
        }),
        sseFrame("content_block_stop", { type: "content_block_stop", index: 2 }),
        sseFrame("content_block_start", {
          type: "content_block_start",
          index: 3,
          content_block: { type: "tool_use", id: "toolu_b", name: "git_status", input: {} },
        }),
        sseFrame("content_block_stop", { type: "content_block_stop", index: 3 }),
        sseFrame("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: {
            output_tokens: 95,
            output_tokens_details: { thinking_tokens: 40 },
          },
        }),
        sseFrame("message_stop", { type: "message_stop" }),
      ].join("");

      const fetchFn = makeMockFetch(() => makeSseResponse(ssePayload));
      const onTextChunks: string[] = [];
      const bus = new StreamingBus();
      const events: StreamingEvent[] = [];
      bus.on((e) => events.push(e));

      const provider = makeProvider(fetchFn, {
        onText: (t) => onTextChunks.push(t),
        streamingBus: bus,
      });

      const msg = asAssistant(await provider.send([{ role: "user", content: "Check files" }]));

      expect(msg.content).toBe("Reading files now.");
      expect(msg.reasoningContent).toBe("Let me check both files.");
      expect(msg.thinkingSignature).toBe("sig_part1_part2");
      expect(msg.finishReason).toBe("tool_calls");
      expect(msg.toolCalls).toEqual<ToolCall[]>([
        { id: "toolu_a", name: "read", args: { filePath: "a.ts" } },
        { id: "toolu_b", name: "git_status", args: {} },
      ]);
      expect(msg.usage).toEqual({
        inputTokens: 1120,
        outputTokens: 95,
        cachedTokens: 800,
        cacheCreationTokens: 200,
        reasoningTokens: 40,
      });

      expect(onTextChunks).toEqual(["Reading ", "files now."]);
      expect(events.filter((e) => e.type === "thinking_delta")).toEqual([
        { type: "thinking_delta", text: "Let me " },
        { type: "thinking_delta", text: "check both files." },
      ]);
      expect(events.filter((e) => e.type === "text_delta")).toEqual([
        { type: "text_delta", text: "Reading " },
        { type: "text_delta", text: "files now." },
      ]);
      expect(events.filter((e) => e.type === "tool_call_delta")).toEqual([
        { type: "tool_call_delta", id: "toolu_a", name: "read", argumentsDelta: "" },
        { type: "tool_call_delta", id: "toolu_a", name: "read", argumentsDelta: '{"filePath":' },
        { type: "tool_call_delta", id: "toolu_a", name: "read", argumentsDelta: '"a.ts"}' },
        { type: "tool_call_delta", id: "toolu_b", name: "git_status", argumentsDelta: "" },
      ]);
    });

    it("handles arbitrary 3-byte chunk splits with multi-byte UTF-8 and CRLF endings", async () => {
      const payload = [
        'event: content_block_start\r\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\r\n\r\n',
        'event: content_block_delta\r\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好 🌍 Helm!"}}\r\n\r\n',
        'event: message_delta\r\ndata: {"type":"message_delta","delta":{"stop_reason":"stop_sequence"},"usage":{"input_tokens":5,"output_tokens":7}}\r\n\r\n',
        'event: message_stop\r\ndata: {"type":"message_stop"}',
      ].join("");

      const fetchFn = makeMockFetch(() => makeByteChunkedSseResponse(payload, 3));
      const provider = makeProvider(fetchFn);
      const msg = asAssistant(await provider.send([{ role: "user", content: "Greet" }]));

      expect(msg.content).toBe("你好 🌍 Helm!");
      expect(msg.finishReason).toBe("stop");
      expect(msg.usage).toEqual({ inputTokens: 5, outputTokens: 7 });
    });

    it("maps max_tokens to finishReason 'length' and end_turn to 'stop'", async () => {
      const fetchFn = makeMockFetch(() =>
        makeSseResponse([
          sseFrame("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          }),
          sseFrame("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Truncated..." },
          }),
          sseFrame("message_delta", {
            type: "message_delta",
            delta: { stop_reason: "max_tokens" },
            usage: { output_tokens: 16384 },
          }),
          sseFrame("message_stop", { type: "message_stop" }),
        ]),
      );

      const provider = makeProvider(fetchFn);
      const msg = asAssistant(await provider.send([{ role: "user", content: "Write a book" }]));
      expect(msg.finishReason).toBe("length");
      expect(msg.content).toBe("Truncated...");
    });

    it("marks invalid or non-object tool_use JSON with __parseError", async () => {
      const fetchFn = makeMockFetch(() =>
        makeSseResponse([
          sseFrame("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_bad", name: "bash", input: {} },
          }),
          sseFrame("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: "{broken" },
          }),
          sseFrame("content_block_start", {
            type: "content_block_start",
            index: 1,
            content_block: { type: "tool_use", id: "toolu_arr", name: "bash", input: {} },
          }),
          sseFrame("content_block_delta", {
            type: "content_block_delta",
            index: 1,
            delta: { type: "input_json_delta", partial_json: "[1,2]" },
          }),
          sseFrame("message_delta", {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
          }),
          sseFrame("message_stop", { type: "message_stop" }),
        ]),
      );

      const provider = makeProvider(fetchFn);
      const msg = asAssistant(await provider.send([{ role: "user", content: "Run" }]));

      expect(msg.toolCalls?.[0]?.args).toEqual({
        __parseError: "Invalid JSON arguments",
        __rawArguments: "{broken",
      });
      expect(msg.toolCalls?.[1]?.args).toEqual({
        __parseError: "Invalid JSON arguments",
        __rawArguments: "[1,2]",
      });
    });

    it("supports live setModel, setMaxTokens, setStreamingBus, and constructor validation", async () => {
      const fetchFn = makeMockFetch(() =>
        makeSseResponse([
          sseFrame("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          }),
          sseFrame("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Hi" },
          }),
          sseFrame("message_stop", { type: "message_stop" }),
        ]),
      );

      const provider = makeProvider(fetchFn, { model: "claude-sonnet-4[1m]" });
      expect(provider.getModel()).toBe("claude-sonnet-4");
      expect(provider.getRawModel()).toBe("claude-sonnet-4[1m]");
      expect(provider.getContextWindowHint()).toBe(1_000_000);
      expect(provider.getMaxTokens()).toBe(16384);

      provider.setModel("claude-opus-4-1[200k]");
      expect(provider.getModel()).toBe("claude-opus-4-1");
      expect(provider.getRawModel()).toBe("claude-opus-4-1[200k]");
      expect(provider.getContextWindowHint()).toBe(200_000);

      provider.setModel("claude-haiku-4-5");
      expect(provider.getContextWindowHint()).toBeUndefined();

      provider.setMaxTokens(4096);
      expect(provider.getMaxTokens()).toBe(4096);

      const bus = new StreamingBus();
      const texts: string[] = [];
      bus.on((e) => {
        if (e.type === "text_delta") texts.push(e.text);
      });
      provider.setStreamingBus(bus);
      await provider.send([{ role: "user", content: "Hi" }]);
      expect(texts).toEqual(["Hi"]);

      expect(() => provider.setModel("   ")).toThrow(/non-empty/);
      expect(() => provider.setMaxTokens(0)).toThrow(/positive finite integer/);
      expect(() => provider.setMaxTokens(1.5)).toThrow(/positive finite integer/);
      expect(() => new AnthropicProvider({ apiKey: "k", maxTokens: -10 })).toThrow(
        /positive finite integer/,
      );
      expect(() => new AnthropicProvider({ apiKey: "k", thinkingBudgetTokens: 0 })).toThrow(
        /positive finite integer/,
      );
      expect(() => new AnthropicProvider({ apiKey: "k", timeout: 0 })).toThrow(
        /positive finite number/,
      );
    });

    it("round-trips thinking + thinkingSignature + toolCalls across multi-turn send() calls", async () => {
      const requestBodies: Record<string, unknown>[] = [];
      let turn = 0;
      const fetchFn = makeMockFetch((_url, init) => {
        requestBodies.push(JSON.parse(String(init.body)));
        turn += 1;
        if (turn === 1) {
          return makeSseResponse([
            sseFrame("content_block_start", {
              type: "content_block_start",
              index: 0,
              content_block: { type: "thinking", thinking: "" },
            }),
            sseFrame("content_block_delta", {
              type: "content_block_delta",
              index: 0,
              delta: { type: "thinking_delta", thinking: "Need to inspect a.ts" },
            }),
            sseFrame("content_block_delta", {
              type: "content_block_delta",
              index: 0,
              delta: { type: "signature_delta", signature: "sig_roundtrip_1" },
            }),
            sseFrame("content_block_stop", { type: "content_block_stop", index: 0 }),
            sseFrame("content_block_start", {
              type: "content_block_start",
              index: 1,
              content_block: { type: "tool_use", id: "toolu_rt_1", name: "read", input: {} },
            }),
            sseFrame("content_block_delta", {
              type: "content_block_delta",
              index: 1,
              delta: { type: "input_json_delta", partial_json: '{"filePath":"a.ts"}' },
            }),
            sseFrame("content_block_stop", { type: "content_block_stop", index: 1 }),
            sseFrame("message_delta", {
              type: "message_delta",
              delta: { stop_reason: "tool_use" },
            }),
            sseFrame("message_stop", { type: "message_stop" }),
          ]);
        }
        return makeSseResponse([
          sseFrame("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          }),
          sseFrame("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "All good!" },
          }),
          sseFrame("message_delta", {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
          }),
          sseFrame("message_stop", { type: "message_stop" }),
        ]);
      });

      const provider = makeProvider(fetchFn, { thinkingBudgetTokens: 1024 });
      const history: Message[] = [
        { role: "system", content: "Be helpful" },
        { role: "user", content: "Read a.ts" },
      ];

      const turn1Msg = await provider.send(history);
      history.push(turn1Msg);
      history.push({ role: "tool", toolCallId: "toolu_rt_1", content: "export const x = 1;" });

      const turn2Msg = asAssistant(await provider.send(history));
      expect(turn2Msg.content).toBe("All good!");
      expect(turn2Msg.finishReason).toBe("stop");

      expect(requestBodies[1]?.system).toBe("Be helpful");
      expect(requestBodies[1]?.messages).toEqual([
        { role: "user", content: "Read a.ts" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Need to inspect a.ts", signature: "sig_roundtrip_1" },
            { type: "tool_use", id: "toolu_rt_1", name: "read", input: { filePath: "a.ts" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_rt_1", content: "export const x = 1;" },
          ],
        },
      ]);
    });
  });

  describe("error classification, SSE errors, timeout, and AbortSignal", () => {
    it("classifies HTTP 401/403/408/429/5xx/4xx into HelmError preserving statusCode", async () => {
      const cases = [
        { status: 401, body: '{"error":{"type":"authentication_error","message":"invalid x-api-key"}}', category: "auth_failure", retryable: false },
        { status: 403, body: '{"error":{"type":"permission_error","message":"forbidden"}}', category: "auth_failure", retryable: false },
        { status: 408, body: '{"error":{"message":"request timed out"}}', category: "timeout", retryable: true },
        { status: 429, body: '{"error":{"type":"rate_limit_error","message":"too many requests"}}', category: "rate_limit", retryable: true },
        { status: 500, body: '{"error":{"type":"api_error","message":"internal error"}}', category: "server_error", retryable: true },
        { status: 529, body: '{"error":{"type":"overloaded_error","message":"overloaded"}}', category: "server_error", retryable: true },
        { status: 400, body: '{"error":{"type":"invalid_request_error","message":"bad body"}}', category: "unknown", retryable: false },
        { status: 404, body: "Not Found", category: "unknown", retryable: false },
      ] as const;

      for (const tc of cases) {
        const fetchFn = makeMockFetch(
          () => new Response(tc.body, { status: tc.status }),
        );
        const provider = makeProvider(fetchFn);

        try {
          await provider.send([{ role: "user", content: "Hi" }]);
          expect.fail(`Expected HTTP ${tc.status} error`);
        } catch (err) {
          expect(err).toBeInstanceOf(HelmError);
          const helmErr = err as HelmError;
          expect(helmErr.agentError.type).toBe("provider");
          expect(helmErr.agentError.category).toBe(tc.category);
          expect(helmErr.agentError.retryable).toBe(tc.retryable);
          if (helmErr.agentError.type === "provider") {
            expect(helmErr.agentError.statusCode).toBe(tc.status);
          }
        }
      }
    });

    it("classifies mid-stream SSE error events accurately", async () => {
      const sseCases = [
        { errType: "overloaded_error", category: "server_error", retryable: true, status: 529 },
        { errType: "rate_limit_error", category: "rate_limit", retryable: true, status: 429 },
        { errType: "authentication_error", category: "auth_failure", retryable: false, status: 401 },
        { errType: "invalid_request_error", category: "unknown", retryable: false, status: 400 },
      ] as const;

      for (const tc of sseCases) {
        const fetchFn = makeMockFetch(() =>
          makeSseResponse([
            sseFrame("message_start", { type: "message_start", message: { usage: { input_tokens: 5 } } }),
            sseFrame("error", {
              type: "error",
              error: { type: tc.errType, message: `failed: ${tc.errType}` },
            }),
          ]),
        );
        const provider = makeProvider(fetchFn);

        try {
          await provider.send([{ role: "user", content: "Hi" }]);
          expect.fail(`Expected SSE error for ${tc.errType}`);
        } catch (err) {
          expect(err).toBeInstanceOf(HelmError);
          const helmErr = err as HelmError;
          expect(helmErr.agentError.category).toBe(tc.category);
          expect(helmErr.agentError.retryable).toBe(tc.retryable);
          if (helmErr.agentError.type === "provider") {
            expect(helmErr.agentError.statusCode).toBe(tc.status);
          }
        }
      }
    });

    it("classifies network fetch failures as retryable network providerError", async () => {
      const fetchFn = makeMockFetch(() => {
        throw new TypeError("fetch failed");
      });
      const provider = makeProvider(fetchFn);

      try {
        await provider.send([{ role: "user", content: "Hi" }]);
        expect.fail("Expected network error");
      } catch (err) {
        expect(err).toBeInstanceOf(HelmError);
        const helmErr = err as HelmError;
        expect(helmErr.agentError.category).toBe("network");
        expect(helmErr.agentError.retryable).toBe(true);
      }
    });

    it("classifies configured request timeout as retryable timeout providerError", async () => {
      const fetchFn = makeMockFetch((_url, init) => {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const abortErr = new Error("Aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          });
        });
      });
      const provider = makeProvider(fetchFn, { timeout: 25 });

      try {
        await provider.send([{ role: "user", content: "Slow" }]);
        expect.fail("Expected timeout error");
      } catch (err) {
        expect(err).toBeInstanceOf(HelmError);
        const helmErr = err as HelmError;
        expect(helmErr.agentError.category).toBe("timeout");
        expect(helmErr.agentError.retryable).toBe(true);
      }
    });

    it("rethrows AbortError cleanly on pre-aborted signal, fetch abort, and mid-stream abort", async () => {
      const fetchFn = makeMockFetch(() => makeSseResponse([]));
      const provider = makeProvider(fetchFn);

      // 1. Pre-aborted signal never invokes fetch
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        provider.send([{ role: "user", content: "Hi" }], preAborted.signal),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(fetchFn).not.toHaveBeenCalled();

      // 2. Abort during fetch
      const fetchAbortCtrl = new AbortController();
      const hangingFetch = makeMockFetch((_url, init) => {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const e = new Error("User aborted");
            e.name = "AbortError";
            reject(e);
          });
        });
      });
      const p2 = makeProvider(hangingFetch, { timeout: 5000 });
      const pending = p2.send([{ role: "user", content: "Hi" }], fetchAbortCtrl.signal);
      fetchAbortCtrl.abort();
      try {
        await pending;
        expect.fail("Expected AbortError");
      } catch (err) {
        expect(err).not.toBeInstanceOf(HelmError);
        expect((err as Error).name).toBe("AbortError");
      }

      // 3. Abort mid-stream
      const streamAbortCtrl = new AbortController();
      const encoder = new TextEncoder();
      const streamFetch = makeMockFetch(() => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                sseFrame("content_block_start", {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "" },
                }) +
                  sseFrame("content_block_delta", {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: "partial" },
                  }),
              ),
            );
            streamAbortCtrl.abort();
          },
        });
        return new Response(stream, { status: 200 });
      });
      const p3 = makeProvider(streamFetch);
      try {
        await p3.send([{ role: "user", content: "Hi" }], streamAbortCtrl.signal);
        expect.fail("Expected mid-stream AbortError");
      } catch (err) {
        expect(err).not.toBeInstanceOf(HelmError);
        expect((err as Error).name).toBe("AbortError");
      }
    });
  });

  describe("responseFormat & live promptCaching setters", () => {
    it("injects concise JSON/schema instructions into system and toggles promptCaching live", async () => {
      const bodies: Record<string, unknown>[] = [];
      const fetchFn = makeMockFetch((_url, init) => {
        bodies.push(JSON.parse(String(init.body)));
        return makeSseResponse([
          sseFrame("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          }),
          sseFrame("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: '{"ok":true}' },
          }),
          sseFrame("message_stop", { type: "message_stop" }),
        ]);
      });

      const provider = makeProvider(fetchFn, {
        responseFormat: { type: "json_object" },
      });
      expect(provider.getResponseFormat()).toEqual({ type: "json_object" });
      expect(provider.getPromptCaching()).toBe(false);

      // 1. No system message + json_object + promptCaching=false -> top-level string system
      await provider.send([{ role: "user", content: "Reply" }]);
      expect(typeof bodies[0]?.system).toBe("string");
      expect(String(bodies[0]?.system)).toContain("valid JSON object");

      // 2. Existing system message + json_schema + live setPromptCaching(true) -> cached block with schema
      const schemaFmt = {
        type: "json_schema" as const,
        name: "summary_out",
        schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      };
      provider.setResponseFormat(schemaFmt);
      provider.setPromptCaching(true);
      expect(provider.getResponseFormat()).toEqual(schemaFmt);
      expect(provider.getPromptCaching()).toBe(true);

      await provider.send([
        { role: "system", content: "You are concise." },
        { role: "user", content: "Reply" },
      ]);
      expect(Array.isArray(bodies[1]?.system)).toBe(true);
      const sysBlocks = bodies[1]?.system as Array<{ type: string; text: string; cache_control?: unknown }>;
      expect(sysBlocks).toHaveLength(1);
      expect(sysBlocks[0]?.cache_control).toEqual({ type: "ephemeral" });
      expect(sysBlocks[0]?.text).toContain("You are concise.");
      expect(sysBlocks[0]?.text).toContain("summary_out");
      expect(sysBlocks[0]?.text).toContain('"required":["ok"]');

      // 3. Clearing responseFormat and disabling promptCaching restores plain behavior
      provider.setResponseFormat(undefined);
      provider.setPromptCaching(false);
      await provider.send([{ role: "user", content: "Plain" }]);
      expect("system" in (bodies[2] ?? {})).toBe(false);
    });
  });

  describe("context_overflow error classification", () => {
    it("classifies HTTP 400/413/422 and SSE invalid_request_error context overflow as context_overflow", async () => {
      for (const [status, msg] of [
        [400, "prompt is too long: 210000 tokens > 200000 maximum"],
        [413, "request too large"],
        [422, "input is too long for context window"],
      ] as const) {
        const fetchFn = makeMockFetch(
          () =>
            new Response(JSON.stringify({ error: { type: "invalid_request_error", message: msg } }), {
              status,
            }),
        );
        const provider = makeProvider(fetchFn);
        try {
          await provider.send([{ role: "user", content: "Hi" }]);
          expect.fail(`Expected HelmError for status ${status}`);
        } catch (err) {
          expect(err).toBeInstanceOf(HelmError);
          const he = err as HelmError;
          expect(he.agentError.type).toBe("provider");
          if (he.agentError.type === "provider") {
            expect(he.agentError.category).toBe("context_overflow");
            expect(he.agentError.retryable).toBe(false);
            expect(he.agentError.statusCode).toBe(status);
          }
        }
      }

      // SSE error event with invalid_request_error + prompt is too long
      const sseFetch = makeMockFetch(() =>
        makeSseResponse([
          sseFrame("error", {
            type: "error",
            error: {
              type: "invalid_request_error",
              message: "prompt is too long: 205000 tokens > 200000 maximum",
            },
          }),
        ]),
      );
      const sseProvider = makeProvider(sseFetch);
      try {
        await sseProvider.send([{ role: "user", content: "Hi" }]);
        expect.fail("Expected SSE context_overflow HelmError");
      } catch (err) {
        expect(err).toBeInstanceOf(HelmError);
        const he = err as HelmError;
        if (he.agentError.type === "provider") {
          expect(he.agentError.category).toBe("context_overflow");
          expect(he.agentError.retryable).toBe(false);
          expect(he.agentError.statusCode).toBe(400);
        }
      }
    });
  });
});
