import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Message, ToolCall, StreamingEvent } from "@helm/core";
import { HelmError, StreamingBus } from "@helm/core";
import { OpenAICompatibleProvider, normalizeModelId } from "./openai-compatible-provider.js";
import type { OpenAICompatibleProviderOptions } from "./openai-compatible-provider.js";

// ── Helpers ───────────────────────────────────────────────────────────────

/** Create a mock SSE stream chunk for text content. */
function textChunk(content: string, finishReason?: string) {
  return {
    choices: [
      {
        index: 0,
        delta: { content },
        finish_reason: finishReason ?? null,
      },
    ],
  };
}

/** Create a mock SSE stream chunk for tool call delta. */
function toolCallChunk(
  index: number,
  partial: {
    id?: string;
    name?: string;
    arguments?: string;
  },
) {
  const fn: Record<string, string> = {};
  if (partial.name !== undefined) fn.name = partial.name;
  if (partial.arguments !== undefined) fn.arguments = partial.arguments;

  return {
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index,
              ...(partial.id ? { id: partial.id } : {}),
              function: fn,
            },
          ],
        },
        finish_reason: null,
      },
    ],
  };
}

/** Create a final chunk with finish_reason. */
function finalChunk(finishReason: string) {
  return {
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: finishReason,
      },
    ],
  };
}

/** Build an async generator from an array of chunks (simulates an SSE stream). */
async function* mockStream(chunks: unknown[]) {
  for (const chunk of chunks) {
    yield chunk;
  }
}

interface MockCreateArgs {
  stream: boolean;
  signal?: AbortSignal;
  model?: string;
  messages?: unknown[];
  tools?: unknown[];
  max_tokens?: number;
  temperature?: number;
  [key: string]: unknown;
}

/** Create a mock OpenAI client that returns a controlled stream. */
function createMockClient(
  chunks: unknown[],
  opts?: { throwOnCreate?: Error },
) {
  const createMock = vi
    .fn()
    .mockImplementation(async (_params: MockCreateArgs) => {
      if (opts?.throwOnCreate) {
        throw opts.throwOnCreate;
      }
      return mockStream(chunks);
    });

  return {
    chat: {
      completions: {
        create: createMock,
      },
    },
  };
}

function makeProvider(
  overrides?: Partial<OpenAICompatibleProviderOptions>,
): OpenAICompatibleProvider {
  return new OpenAICompatibleProvider({
    apiKey: "test-key",
    ...overrides,
  });
}

/** Narrow a Message to the assistant variant for testing. */
function asAssistant(msg: Message): {
  role: "assistant";
  content: string;
  toolCalls?: ToolCall[];
} {
  if (msg.role !== "assistant") {
    throw new Error(`Expected assistant message but got ${msg.role}`);
  }
  return msg;
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("OpenAICompatibleProvider", () => {
  // ── Message conversion ─────────────────────────────────────────────────

  describe("message conversion (Helm → OpenAI)", () => {
    it("converts a UserMessage to OpenAI user role", async () => {
      const mockClient = createMockClient([
        textChunk("Hello!", "stop"),
      ]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(
        mockStream([textChunk("Hello!", "stop")]),
      );

      // We test message conversion indirectly by checking what was sent
      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const messages: Message[] = [{ role: "user", content: "Hi" }];
      await provider.send(messages);

      expect(mockClient.chat.completions.create).toHaveBeenCalledTimes(1);
      const callArg = mockClient.chat.completions.create.mock
        .calls[0][0] as MockCreateArgs;
      expect(callArg.messages).toEqual([{ role: "user", content: "Hi" }]);
    });

    it("converts an AssistantMessage to OpenAI assistant role", async () => {
      const mockClient = createMockClient([
        textChunk("OK", "stop"),
      ]);

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const messages: Message[] = [
        { role: "user", content: "question" },
        { role: "assistant", content: "answer" },
      ];
      await provider.send(messages);

      const callArg = mockClient.chat.completions.create.mock
        .calls[0][0] as MockCreateArgs;
      expect(callArg.messages).toHaveLength(2);
      expect(callArg.messages?.[0]).toEqual({
        role: "user",
        content: "question",
      });
      expect(callArg.messages?.[1]).toEqual({
        role: "assistant",
        content: "answer",
      });
    });

    it("converts an AssistantMessage with tool calls to OpenAI format", async () => {
      const mockClient = createMockClient([
        textChunk("OK", "stop"),
      ]);

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const messages: Message[] = [
        { role: "user", content: "question" },
        {
          role: "assistant",
          content: "Let me check",
          toolCalls: [
            {
              id: "call_123",
              name: "read",
              args: { filePath: "test.txt" },
            },
          ],
        },
      ];
      await provider.send(messages);

      const callArg = mockClient.chat.completions.create.mock
        .calls[0][0] as MockCreateArgs;
      const assistantMsg = callArg.messages?.[1] as Record<string, unknown>;
      expect(assistantMsg.role).toBe("assistant");
      expect(assistantMsg.content).toBe("Let me check");
      expect(assistantMsg.tool_calls).toEqual([
        {
          id: "call_123",
          type: "function",
          function: {
            name: "read",
            arguments: '{"filePath":"test.txt"}',
          },
        },
      ]);
    });

    it("converts a ToolResult to OpenAI tool role with tool_call_id", async () => {
      const mockClient = createMockClient([
        textChunk("Got it", "stop"),
      ]);

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const messages: Message[] = [
        { role: "user", content: "question" },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call_123",
              name: "read",
              args: { filePath: "test.txt" },
            },
          ],
        },
        {
          role: "tool",
          content: "file contents here",
          toolCallId: "call_123",
        },
      ];
      await provider.send(messages);

      const callArg = mockClient.chat.completions.create.mock
        .calls[0][0] as MockCreateArgs;
      const toolMsg = callArg.messages?.[2] as Record<string, unknown>;
      expect(toolMsg.role).toBe("tool");
      expect(toolMsg.content).toBe("file contents here");
      expect(toolMsg.tool_call_id).toBe("call_123");
    });
  });

  // ── Response parsing ──────────────────────────────────────────────────

  describe("response parsing (OpenAI stream → Helm Message)", () => {
    it("returns AssistantMessage from text-only response", async () => {
      const chunks = [
        textChunk("Hello"),
        textChunk(" world!"),
        finalChunk("stop"),
      ];

      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(
        mockStream(chunks),
      );

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const result = await provider.send([
        { role: "user", content: "Hi" },
      ]);

      const assistant = asAssistant(result);
      expect(assistant.role).toBe("assistant");
      expect(assistant.content).toBe("Hello world!");
      expect(assistant.toolCalls).toBeUndefined();
    });

    it("returns AssistantMessage with tool calls", async () => {
      const chunks = [
        textChunk("Let me check that."),
        toolCallChunk(0, {
          id: "call_abc",
          name: "read",
          arguments: '{"filePath":"test.txt"}',
        }),
        finalChunk("tool_calls"),
      ];

      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(
        mockStream(chunks),
      );

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const result = await provider.send([
        { role: "user", content: "Read test.txt" },
      ]);

      const assistant1 = asAssistant(result);
      expect(assistant1.role).toBe("assistant");
      expect(assistant1.content).toBe("Let me check that.");
      expect(assistant1.toolCalls).toHaveLength(1);
      expect(assistant1.toolCalls?.[0]).toMatchObject({
        id: "call_abc",
        name: "read",
        args: { filePath: "test.txt" },
      });
    });

    it("handles streaming tool calls across multiple chunks", async () => {
      // Simulate OpenAI streaming tool calls in multiple chunks
      const chunks = [
        toolCallChunk(0, {
          id: "call_xyz",
          name: "bash",
        }),
        toolCallChunk(0, {
          arguments: '{"comman',
        }),
        toolCallChunk(0, {
          arguments: 'd":"ls -la"}',
        }),
        finalChunk("tool_calls"),
      ];

      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(
        mockStream(chunks),
      );

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const result = await provider.send([
        { role: "user", content: "List files" },
      ]);

      const assistant2 = asAssistant(result);
      expect(assistant2.toolCalls).toHaveLength(1);
      expect(assistant2.toolCalls?.[0]).toMatchObject({
        id: "call_xyz",
        name: "bash",
        args: { command: "ls -la" },
      });
    });

    it("handles multiple tool calls in one response", async () => {
      const chunks = [
        toolCallChunk(0, {
          id: "call_1",
          name: "read",
          arguments: '{"filePath":"a.txt"}',
        }),
        toolCallChunk(1, {
          id: "call_2",
          name: "read",
          arguments: '{"filePath":"b.txt"}',
        }),
        finalChunk("tool_calls"),
      ];

      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(
        mockStream(chunks),
      );

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const result = await provider.send([
        { role: "user", content: "Read two files" },
      ]);

      const assistant3 = asAssistant(result);
      expect(assistant3.toolCalls).toHaveLength(2);
      expect(assistant3.toolCalls?.[0].id).toBe("call_1");
      expect(assistant3.toolCalls?.[0].name).toBe("read");
      expect(assistant3.toolCalls?.[1].id).toBe("call_2");
      expect(assistant3.toolCalls?.[1].name).toBe("read");
    });

    it("returns empty content when response has only tool calls", async () => {
      const chunks = [
        toolCallChunk(0, {
          id: "call_abc",
          name: "bash",
          arguments: '{"command":"ls"}',
        }),
        finalChunk("tool_calls"),
      ];

      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(
        mockStream(chunks),
      );

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const result = await provider.send([
        { role: "user", content: "List files" },
      ]);

      const assistant4 = asAssistant(result);
      expect(assistant4.content).toBe("");
      expect(assistant4.toolCalls).toBeDefined();
    });
  });

  // ── Tool definition conversion ────────────────────────────────────────

  describe("tool definition conversion", () => {
    it("sends tools in OpenAI format when set", async () => {
      const mockClient = createMockClient([
        textChunk("OK", "stop"),
      ]);

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      provider.setTools([
        {
          name: "read",
          description: "Read a file",
          parameters: {
            type: "object",
            properties: {
              filePath: { type: "string" },
            },
            required: ["filePath"],
          },
        },
      ]);

      await provider.send([{ role: "user", content: "Hi" }]);

      const callArg = mockClient.chat.completions.create.mock
        .calls[0][0] as MockCreateArgs;
      expect(callArg.tools).toEqual([
        {
          type: "function",
          function: {
            name: "read",
            description: "Read a file",
            parameters: {
              type: "object",
              properties: {
                filePath: { type: "string" },
              },
              required: ["filePath"],
            },
          },
        },
      ]);
    });

    it("does not send tools when none are set", async () => {
      const mockClient = createMockClient([
        textChunk("OK", "stop"),
      ]);

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      await provider.send([{ role: "user", content: "Hi" }]);

      const callArg = mockClient.chat.completions.create.mock
        .calls[0][0] as MockCreateArgs;
      expect(callArg.tools).toBeUndefined();
    });
  });

  // ── Error mapping ─────────────────────────────────────────────────────

  describe("error mapping", () => {
    it("maps 401 to auth_failure (non-retryable)", async () => {
      const authError = Object.assign(new Error("Invalid API key"), {
        status: 401,
        name: "AuthenticationError",
      });

      const mockClient = createMockClient([], {
        throwOnCreate: authError,
      });

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      await expect(
        provider.send([{ role: "user", content: "Hi" }]),
      ).rejects.toThrow(HelmError);

      try {
        await provider.send([{ role: "user", content: "Hi" }]);
        expect.fail("Should have thrown");
      } catch (err) {
        const helmErr = err as HelmError;
        expect(helmErr.agentError.type).toBe("provider");
        expect(helmErr.agentError.category).toBe("auth_failure");
        expect(helmErr.agentError.retryable).toBe(false);
        if (helmErr.agentError.type === "provider") {
          expect(helmErr.agentError.statusCode).toBe(401);
        }
      }
    });

    it("maps 403 to auth_failure (non-retryable)", async () => {
      const permError = Object.assign(new Error("Forbidden"), {
        status: 403,
      });

      const mockClient = createMockClient([], {
        throwOnCreate: permError,
      });

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      try {
        await provider.send([{ role: "user", content: "Hi" }]);
        expect.fail("Should have thrown");
      } catch (err) {
        const helmErr = err as HelmError;
        expect(helmErr.agentError.category).toBe("auth_failure");
        expect(helmErr.agentError.retryable).toBe(false);
      }
    });

    it("maps 429 to rate_limit (retryable)", async () => {
      const rateError = Object.assign(new Error("Too many requests"), {
        status: 429,
      });

      const mockClient = createMockClient([], {
        throwOnCreate: rateError,
      });

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      try {
        await provider.send([{ role: "user", content: "Hi" }]);
        expect.fail("Should have thrown");
      } catch (err) {
        const helmErr = err as HelmError;
        expect(helmErr.agentError.category).toBe("rate_limit");
        expect(helmErr.agentError.retryable).toBe(true);
        if (helmErr.agentError.type === "provider") {
          expect(helmErr.agentError.statusCode).toBe(429);
        }
      }
    });

    it("maps 500 to server_error (retryable)", async () => {
      const serverError = Object.assign(new Error("Internal error"), {
        status: 500,
      });

      const mockClient = createMockClient([], {
        throwOnCreate: serverError,
      });

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      try {
        await provider.send([{ role: "user", content: "Hi" }]);
        expect.fail("Should have thrown");
      } catch (err) {
        const helmErr = err as HelmError;
        expect(helmErr.agentError.category).toBe("server_error");
        expect(helmErr.agentError.retryable).toBe(true);
        if (helmErr.agentError.type === "provider") {
          expect(helmErr.agentError.statusCode).toBe(500);
        }
      }
    });

    it("maps 502/503 to server_error (retryable)", async () => {
      const serverError = Object.assign(new Error("Bad gateway"), {
        status: 502,
      });

      const mockClient = createMockClient([], {
        throwOnCreate: serverError,
      });

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      try {
        await provider.send([{ role: "user", content: "Hi" }]);
        expect.fail("Should have thrown");
      } catch (err) {
        const helmErr = err as HelmError;
        expect(helmErr.agentError.category).toBe("server_error");
        expect(helmErr.agentError.retryable).toBe(true);
      }
    });

    it("maps APIConnectionError to network (retryable)", async () => {
      const connError = Object.assign(new Error("Connection refused"), {
        name: "APIConnectionError",
      });

      const mockClient = createMockClient([], {
        throwOnCreate: connError,
      });

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      try {
        await provider.send([{ role: "user", content: "Hi" }]);
        expect.fail("Should have thrown");
      } catch (err) {
        const helmErr = err as HelmError;
        expect(helmErr.agentError.category).toBe("network");
        expect(helmErr.agentError.retryable).toBe(true);
      }
    });

    it("maps api_connection_error type to network (retryable)", async () => {
      const connError = Object.assign(new Error("Connection failed"), {
        type: "api_connection_error",
      });

      const mockClient = createMockClient([], {
        throwOnCreate: connError,
      });

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      try {
        await provider.send([{ role: "user", content: "Hi" }]);
        expect.fail("Should have thrown");
      } catch (err) {
        const helmErr = err as HelmError;
        expect(helmErr.agentError.category).toBe("network");
        expect(helmErr.agentError.retryable).toBe(true);
      }
    });

    it("maps APITimeoutError to timeout (retryable)", async () => {
      const timeoutError = Object.assign(new Error("Request timed out"), {
        name: "APITimeoutError",
      });

      const mockClient = createMockClient([], {
        throwOnCreate: timeoutError,
      });

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      try {
        await provider.send([{ role: "user", content: "Hi" }]);
        expect.fail("Should have thrown");
      } catch (err) {
        const helmErr = err as HelmError;
        expect(helmErr.agentError.category).toBe("timeout");
        expect(helmErr.agentError.retryable).toBe(true);
      }
    });

    it("maps unknown errors to unknown (non-retryable)", async () => {
      const unknownError = new Error("Something weird happened");

      const mockClient = createMockClient([], {
        throwOnCreate: unknownError,
      });

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      try {
        await provider.send([{ role: "user", content: "Hi" }]);
        expect.fail("Should have thrown");
      } catch (err) {
        const helmErr = err as HelmError;
        expect(helmErr.agentError.category).toBe("unknown");
        expect(helmErr.agentError.retryable).toBe(false);
      }
    });
  });

  // ── Interface compliance ──────────────────────────────────────────────

  describe("Provider interface", () => {
    it("implements the Provider interface (returns correct shape)", async () => {
      const mockClient = createMockClient([
        textChunk("Hello!", "stop"),
      ]);

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const result = await provider.send([
        { role: "user", content: "Hi" },
      ]);

      expect(result).toHaveProperty("role", "assistant");
      expect(typeof result.content).toBe("string");
    });

    it("accepts optional AbortSignal parameter", async () => {
      const controller = new AbortController();
      const mockClient = createMockClient([
        textChunk("OK", "stop"),
      ]);

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      await provider.send(
        [{ role: "user", content: "Hi" }],
        controller.signal,
      );

      // Signal should have been passed through
      const callArg = mockClient.chat.completions.create.mock
        .calls[0][1] as { signal?: AbortSignal };
      expect(callArg?.signal).toBe(controller.signal);
    });
  });

  // ── Cancellation ──────────────────────────────────────────────────────

  describe("cancellation", () => {
    it("throws AbortError when signal is already aborted", async () => {
      const controller = new AbortController();
      controller.abort();

      const provider = makeProvider();

      await expect(
        provider.send(
          [{ role: "user", content: "Hi" }],
          controller.signal,
        ),
      ).rejects.toThrow("The operation was aborted");
    });
  });

  // ── Configuration defaults ────────────────────────────────────────────

  describe("configuration defaults", () => {
    it("uses DeepSeek defaults", async () => {
      const mockClient = createMockClient([
        textChunk("OK", "stop"),
      ]);

      const provider = new OpenAICompatibleProvider({ apiKey: "key" });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      await provider.send([{ role: "user", content: "Hi" }]);

      const callArg = mockClient.chat.completions.create.mock
        .calls[0][0] as MockCreateArgs;
      expect(callArg.model).toBe("deepseek-v4-flash");
      expect(callArg.max_tokens).toBe(16384);
      expect(callArg.temperature).toBe(0.7);
      expect(provider.getMaxTokens()).toBe(16384);
    });

    it("allows custom configuration", async () => {
      const mockClient = createMockClient([
        textChunk("OK", "stop"),
      ]);

      const provider = new OpenAICompatibleProvider({
        apiKey: "key",
        model: "deepseek-v4-pro",
        baseURL: "https://custom.api.com",
        maxTokens: 8000,
        temperature: 0.3,
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      await provider.send([{ role: "user", content: "Hi" }]);

      const callArg = mockClient.chat.completions.create.mock
        .calls[0][0] as MockCreateArgs;
      expect(callArg.model).toBe("deepseek-v4-pro");
      expect(callArg.max_tokens).toBe(8000);
      expect(callArg.temperature).toBe(0.3);
    });
  });

  // ── Tools setTools / getter/setter ────────────────────────────────────

  describe("setTools", () => {
    it("preserves tool definitions via setTools", () => {
      const provider = makeProvider();

      const toolDefs = [
        {
          name: "bash",
          description: "Execute bash",
          parameters: { type: "object", properties: {} },
        },
      ];

      provider.setTools(toolDefs);
      expect(provider.tools).toEqual(toolDefs);
    });

    it("allows clearing tools via setter", () => {
      const provider = makeProvider();
      provider.setTools([
        { name: "bash", description: "d", parameters: {} },
      ]);
      provider.tools = undefined;
      expect(provider.tools).toBeUndefined();
    });
  });

  // ── StreamingBus integration ──────────────────────────────────────────

  describe("StreamingBus integration", () => {
    it("emits text_delta events to the bus", async () => {
      const chunks = [
        textChunk("Hello"),
        textChunk(" world!"),
        finalChunk("stop"),
      ];

      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(
        mockStream(chunks),
      );

      const bus = new StreamingBus();
      const received: StreamingEvent[] = [];
      bus.on((e) => received.push(e));

      const provider = makeProvider({ streamingBus: bus });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      await provider.send([{ role: "user", content: "Hi" }]);

      const textDeltas = received.filter((e) => e.type === "text_delta");
      expect(textDeltas).toEqual([
        { type: "text_delta", text: "Hello" },
        { type: "text_delta", text: " world!" },
      ]);
    });

    it("emits tool_call_delta events to the bus", async () => {
      const chunks = [
        toolCallChunk(0, { id: "call_1", name: "read" }),
        toolCallChunk(0, { arguments: '{"filePath":"test.txt"}' }),
        finalChunk("tool_calls"),
      ];

      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(
        mockStream(chunks),
      );

      const bus = new StreamingBus();
      const received: StreamingEvent[] = [];
      bus.on((e) => received.push(e));

      const provider = makeProvider({ streamingBus: bus });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      await provider.send([{ role: "user", content: "Read file" }]);

      const toolDeltas = received.filter(
        (e) => e.type === "tool_call_delta",
      );
      expect(toolDeltas.length).toBeGreaterThanOrEqual(2);
      expect(toolDeltas[0]).toMatchObject({
        type: "tool_call_delta",
        id: "call_1",
        name: "read",
      });
    });

    it("emits thinking_delta for reasoning_content", async () => {
      // Create chunks with reasoning_content (DeepSeek-specific)
      const thinkingChunk = {
        choices: [
          {
            index: 0,
            delta: { reasoning_content: "Let me think..." },
            finish_reason: null,
          },
        ],
      };
      const answerChunk = textChunk("The answer is 42.");
      const chunks = [thinkingChunk, answerChunk, finalChunk("stop")];

      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(
        mockStream(chunks),
      );

      const bus = new StreamingBus();
      const received: StreamingEvent[] = [];
      bus.on((e) => received.push(e));

      const provider = makeProvider({ streamingBus: bus });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      await provider.send([{ role: "user", content: "Think" }]);

      const thinkingDeltas = received.filter(
        (e) => e.type === "thinking_delta",
      );
      expect(thinkingDeltas).toEqual([
        { type: "thinking_delta", text: "Let me think..." },
      ]);
    });

    it("setStreamingBus replaces the bus", async () => {
      const chunks = [textChunk("Hi"), finalChunk("stop")];

      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(
        mockStream(chunks),
      );

      const bus1 = new StreamingBus();
      const bus2 = new StreamingBus();
      const received1: StreamingEvent[] = [];
      const received2: StreamingEvent[] = [];
      bus1.on((e) => received1.push(e));
      bus2.on((e) => received2.push(e));

      const provider = makeProvider({ streamingBus: bus1 });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      provider.setStreamingBus(bus2);
      await provider.send([{ role: "user", content: "Hi" }]);

      // bus1 should NOT receive events (replaced before send)
      expect(received1.filter((e) => e.type === "text_delta")).toHaveLength(0);
      // bus2 SHOULD receive events
      expect(received2.filter((e) => e.type === "text_delta")).toHaveLength(1);
    });

    it("works without a bus (backward compatible)", async () => {
      const chunks = [textChunk("OK"), finalChunk("stop")];

      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(
        mockStream(chunks),
      );

      const provider = makeProvider(); // no bus
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      // Should not throw
      const result = await provider.send([
        { role: "user", content: "Hi" },
      ]);
      expect(asAssistant(result).content).toBe("OK");
    });

    it("stats accumulate correctly through the bus", async () => {
      const chunks = [
        textChunk("Hello"),
        textChunk(" world"),
        toolCallChunk(0, { id: "c1", name: "bash", arguments: '{"cmd":"ls"}' }),
        finalChunk("tool_calls"),
      ];

      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(
        mockStream(chunks),
      );

      const bus = new StreamingBus();
      const provider = makeProvider({ streamingBus: bus });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      await provider.send([{ role: "user", content: "List files" }]);

      expect(bus.stats.textTokens).toBe(11); // "Hello" + " world"
      expect(bus.stats.textDeltaCount).toBe(2);
      expect(bus.stats.toolCallDeltaCount).toBeGreaterThanOrEqual(1);
    });
  });

  // ── Stream options, usage, reasoning & malformed args ─────────────────

  describe("SSE usage, reasoningContent, and edge cases", () => {
    it("sends stream_options.include_usage by default and can disable it", async () => {
      const mockClient = createMockClient([textChunk("OK", "stop")]);
      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      await provider.send([{ role: "user", content: "Hi" }]);
      const defaultArg = mockClient.chat.completions.create.mock.calls[0][0] as MockCreateArgs;
      expect(defaultArg.stream_options).toEqual({ include_usage: true });

      const providerNoUsage = makeProvider({ includeUsage: false });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (providerNoUsage as any).client = mockClient;
      await providerNoUsage.send([{ role: "user", content: "Hi" }]);
      const disabledArg = mockClient.chat.completions.create.mock.calls[1][0] as MockCreateArgs;
      expect(disabledArg.stream_options).toBeUndefined();
    });

    it("captures chunk.usage even when choices is empty", async () => {
      const chunks = [
        textChunk("Done"),
        finalChunk("stop"),
        {
          choices: [],
          usage: {
            prompt_tokens: 12,
            completion_tokens: 34,
            total_tokens: 46,
            completion_tokens_details: { reasoning_tokens: 10 },
          },
        },
      ];
      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(mockStream(chunks));

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const result = await provider.send([{ role: "user", content: "Hi" }]);
      if (result.role === "assistant") {
        expect(result.usage).toEqual({
          inputTokens: 12,
          outputTokens: 34,
          reasoningTokens: 10,
        });
      } else {
        expect.fail("Expected assistant message");
      }
    });

    it("captures finish_reason when delta is missing", async () => {
      const chunks = [
        textChunk("Hi"),
        { choices: [{ index: 0, finish_reason: "stop" }] },
      ];
      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(mockStream(chunks));

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const result = await provider.send([{ role: "user", content: "Hi" }]);
      expect(asAssistant(result).content).toBe("Hi");
    });

    it("accumulates reasoningContent and echoes it in outbound assistant messages", async () => {
      const chunks = [
        { choices: [{ index: 0, delta: { reasoning_content: "Step 1. " }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { reasoning_content: "Step 2." }, finish_reason: null }] },
        textChunk("42", "stop"),
      ];
      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(mockStream(chunks));

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const first = await provider.send([
        { role: "system", content: "You are concise." },
        { role: "user", content: "Think" },
      ]);
      expect(first.role).toBe("assistant");
      if (first.role === "assistant") {
        expect(first.reasoningContent).toBe("Step 1. Step 2.");
      }

      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(
        mockStream([textChunk("OK", "stop")]),
      );
      await provider.send([
        { role: "system", content: "You are concise." },
        { role: "user", content: "Think" },
        first,
        { role: "user", content: "Continue" },
      ]);
      const secondCall = mockClient.chat.completions.create.mock.calls[1][0] as MockCreateArgs;
      expect(secondCall.messages?.[0]).toEqual({ role: "system", content: "You are concise." });
      expect((secondCall.messages?.[2] as Record<string, unknown>).reasoning_content).toBe("Step 1. Step 2.");
    });

    it("sorts out-of-order streaming tool calls by index", async () => {
      const chunks = [
        toolCallChunk(1, { id: "call_second", name: "read", arguments: '{"p":"b"}' }),
        toolCallChunk(0, { id: "call_first", name: "read", arguments: '{"p":"a"}' }),
        finalChunk("tool_calls"),
      ];
      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(mockStream(chunks));

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const result = await provider.send([{ role: "user", content: "Read both" }]);
      const assistant = asAssistant(result);
      expect(assistant.toolCalls?.map((t) => t.id)).toEqual(["call_first", "call_second"]);
    });

    it("marks malformed or non-object tool call JSON with __parseError", async () => {
      const chunks = [
        toolCallChunk(0, { id: "call_bad", name: "bash", arguments: "{broken" }),
        toolCallChunk(1, { id: "call_arr", name: "bash", arguments: "[1,2,3]" }),
        finalChunk("tool_calls"),
      ];
      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(mockStream(chunks));

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const result = await provider.send([{ role: "user", content: "Run" }]);
      const assistant = asAssistant(result);
      expect(assistant.toolCalls?.[0].args).toMatchObject({
        __parseError: "Invalid JSON arguments",
        __rawArguments: "{broken",
      });
      expect(assistant.toolCalls?.[1].args).toMatchObject({
        __parseError: "Invalid JSON arguments",
        __rawArguments: "[1,2,3]",
      });
    });

    it("maps real OpenAI SDK error classes and HTTP 408 correctly", async () => {
      const OpenAIMod = (await import("openai")).default;
      const cases = [
        {
          err: new OpenAIMod.APIConnectionTimeoutError({ message: "timed out" }),
          category: "timeout",
          retryable: true,
        },
        {
          err: new OpenAIMod.APIConnectionError({ message: "conn lost" }),
          category: "network",
          retryable: true,
        },
        {
          err: Object.assign(new Error("Request Timeout"), { status: 408 }),
          category: "timeout",
          retryable: true,
        },
      ];

      for (const tc of cases) {
        const mockClient = createMockClient([], { throwOnCreate: tc.err });
        const provider = makeProvider();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (provider as any).client = mockClient;

        try {
          await provider.send([{ role: "user", content: "Hi" }]);
          expect.fail(`Expected ${tc.category}`);
        } catch (err) {
          const helmErr = err as HelmError;
          expect(helmErr.agentError.category).toBe(tc.category);
          expect(helmErr.agentError.retryable).toBe(tc.retryable);
          expect(helmErr.cause).toBe(tc.err);
        }
      }

      const abortErr = new OpenAIMod.APIUserAbortError({ message: "aborted" });
      const mockAbortClient = createMockClient([], { throwOnCreate: abortErr });
      const abortProvider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (abortProvider as any).client = mockAbortClient;
      await expect(abortProvider.send([{ role: "user", content: "Hi" }])).rejects.toMatchObject({
        name: "AbortError",
      });
    });

    it("supports live getMaxTokens/setMaxTokens and validates positive finite integers", async () => {
      const mockClient = createMockClient([textChunk("OK", "stop")]);
      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      expect(provider.getMaxTokens()).toBe(16384);
      provider.setMaxTokens(32768);
      expect(provider.getMaxTokens()).toBe(32768);

      await provider.send([{ role: "user", content: "Hi" }]);
      const callArg = mockClient.chat.completions.create.mock.calls[0][0] as MockCreateArgs;
      expect(callArg.max_tokens).toBe(32768);

      expect(() => provider.setMaxTokens(0)).toThrow(/positive finite integer/);
      expect(() => provider.setMaxTokens(-100)).toThrow(/positive finite integer/);
      expect(() => provider.setMaxTokens(1024.5)).toThrow(/positive finite integer/);
      expect(() => provider.setMaxTokens(NaN)).toThrow(/positive finite integer/);
      expect(() => provider.setMaxTokens(Infinity)).toThrow(/positive finite integer/);
      expect(() => new OpenAICompatibleProvider({ apiKey: "k", maxTokens: -1 })).toThrow(
        /positive finite integer/,
      );
    });

    it("normalizes Claude-style context-window annotations and uses apiModel in API requests", async () => {
      expect(normalizeModelId("hy4-flash[1m]")).toEqual({
        apiModel: "hy4-flash",
        rawModel: "hy4-flash[1m]",
        contextWindowHint: 1_000_000,
      });
      expect(normalizeModelId("hy4-flash[1M]")).toEqual({
        apiModel: "hy4-flash",
        rawModel: "hy4-flash[1M]",
        contextWindowHint: 1_000_000,
      });
      expect(normalizeModelId("claude-sonnet-4[200k]")).toEqual({
        apiModel: "claude-sonnet-4",
        rawModel: "claude-sonnet-4[200k]",
        contextWindowHint: 200_000,
      });
      expect(normalizeModelId("deepseek-chat[128k]")).toEqual({
        apiModel: "deepseek-chat",
        rawModel: "deepseek-chat[128k]",
        contextWindowHint: 128_000,
      });
      expect(normalizeModelId("model[512k]")).toEqual({
        apiModel: "model",
        rawModel: "model[512k]",
        contextWindowHint: 512_000,
      });
      expect(normalizeModelId("model[2m]")).toEqual({
        apiModel: "model",
        rawModel: "model[2m]",
        contextWindowHint: 2_000_000,
      });
      expect(normalizeModelId("hy4-flash")).toEqual({
        apiModel: "hy4-flash",
        rawModel: "hy4-flash",
      });
      expect(normalizeModelId("deepseek-r1:7b")).toEqual({
        apiModel: "deepseek-r1:7b",
        rawModel: "deepseek-r1:7b",
      });

      const mockClient = createMockClient([textChunk("OK", "stop")]);
      const provider = new OpenAICompatibleProvider({
        apiKey: "key",
        model: "hy4-flash[1m]",
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      expect(provider.getModel()).toBe("hy4-flash");
      expect(provider.getRawModel()).toBe("hy4-flash[1m]");
      expect(provider.getContextWindowHint()).toBe(1_000_000);

      await provider.send([{ role: "user", content: "Hi" }]);
      const call1 = mockClient.chat.completions.create.mock.calls[0][0] as MockCreateArgs;
      expect(call1.model).toBe("hy4-flash");

      // Re-normalize via setModel()
      provider.setModel("claude-sonnet-4[200k]");
      expect(provider.getModel()).toBe("claude-sonnet-4");
      expect(provider.getRawModel()).toBe("claude-sonnet-4[200k]");
      expect(provider.getContextWindowHint()).toBe(200_000);

      // Switching to a plain model clears contextWindowHint
      provider.setModel("gpt-4.1-mini");
      expect(provider.getModel()).toBe("gpt-4.1-mini");
      expect(provider.getRawModel()).toBe("gpt-4.1-mini");
      expect(provider.getContextWindowHint()).toBeUndefined();
    });

    it("returns finishReason on the assembled assistant Message (including length)", async () => {
      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create)
        .mockResolvedValueOnce(
          mockStream([
            { choices: [{ index: 0, delta: { reasoning_content: "long thoughts" }, finish_reason: null }] },
            finalChunk("length"),
          ]),
        )
        .mockResolvedValueOnce(
          mockStream([textChunk("Done"), { choices: [{ index: 0, finish_reason: "stop" }] }]),
        );

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const truncatedMsg = await provider.send([{ role: "user", content: "Think hard" }]);
      expect(truncatedMsg.role).toBe("assistant");
      if (truncatedMsg.role === "assistant") {
        expect(truncatedMsg.finishReason).toBe("length");
        expect(truncatedMsg.content).toBe("");
        expect(truncatedMsg.reasoningContent).toBe("long thoughts");
      }

      const stopMsg = await provider.send([{ role: "user", content: "Say done" }]);
      expect(stopMsg.role).toBe("assistant");
      if (stopMsg.role === "assistant") {
        expect(stopMsg.finishReason).toBe("stop");
      }
    });

    it("falls back to delta.reasoning when delta.reasoning_content is absent", async () => {
      const chunks = [
        { choices: [{ index: 0, delta: { reasoning: "OpenRouter thought 1. " }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { reasoning: "Thought 2." }, finish_reason: null }] },
        textChunk("Final answer", "stop"),
      ];
      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(mockStream(chunks));

      const bus = new StreamingBus();
      const thinkingEvents: StreamingEvent[] = [];
      bus.on((e) => {
        if (e.type === "thinking_delta") thinkingEvents.push(e);
      });

      const provider = makeProvider({ streamingBus: bus });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const result = await provider.send([{ role: "user", content: "Reason" }]);
      expect(result.role).toBe("assistant");
      if (result.role === "assistant") {
        expect(result.reasoningContent).toBe("OpenRouter thought 1. Thought 2.");
        expect(result.content).toBe("Final answer");
      }
      expect(thinkingEvents).toEqual([
        { type: "thinking_delta", text: "OpenRouter thought 1. " },
        { type: "thinking_delta", text: "Thought 2." },
      ]);
    });

    it("synthesizes deterministic call_<index> id when endpoint omits tool_call.id", async () => {
      const chunks = [
        toolCallChunk(0, { name: "read", arguments: '{"filePath":"a.ts"}' }),
        toolCallChunk(2, { name: "ls", arguments: "{}" }),
        finalChunk("tool_calls"),
      ];
      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create).mockResolvedValueOnce(mockStream(chunks));

      const bus = new StreamingBus();
      const deltaIds: string[] = [];
      bus.on((e) => {
        if (e.type === "tool_call_delta") deltaIds.push(e.id);
      });

      const provider = makeProvider({ streamingBus: bus });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const result = await provider.send([{ role: "user", content: "Inspect" }]);
      const assistant = asAssistant(result);
      expect(assistant.toolCalls?.map((tc) => tc.id)).toEqual(["call_0", "call_2"]);
      expect(deltaIds).toEqual(["call_0", "call_2"]);
    });

    it("preserves HTTP 400/404/422 status on fallback providerError(unknown)", async () => {
      for (const status of [400, 404, 422]) {
        const apiErr = Object.assign(new Error(`Bad request ${status}`), { status });
        const mockClient = createMockClient([], { throwOnCreate: apiErr });
        const provider = makeProvider();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (provider as any).client = mockClient;

        try {
          await provider.send([{ role: "user", content: "Hi" }]);
          expect.fail(`Expected status ${status} error`);
        } catch (err) {
          const helmErr = err as HelmError;
          expect(helmErr.agentError.type).toBe("provider");
          expect(helmErr.agentError.category).toBe("unknown");
          expect(helmErr.agentError.retryable).toBe(false);
          if (helmErr.agentError.type === "provider") {
            expect(helmErr.agentError.statusCode).toBe(status);
          }
          expect(helmErr.message).toContain(`(${status})`);
        }
      }
    });

    it("falls back gracefully on HTTP 400 mentioning stream_options and persists includeUsage=false", async () => {
      const streamOptionsErr = Object.assign(
        new Error("400 Unrecognized request argument supplied: stream_options"),
        { status: 400 },
      );
      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create)
        .mockRejectedValueOnce(streamOptionsErr)
        .mockResolvedValueOnce(mockStream([textChunk("Recovered!", "stop")]))
        .mockResolvedValueOnce(mockStream([textChunk("Second turn", "stop")]));

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      // Turn 1: tries with stream_options, gets 400, immediately retries without stream_options
      const res1 = asAssistant(await provider.send([{ role: "user", content: "Hi" }]));
      expect(res1.content).toBe("Recovered!");
      expect(mockClient.chat.completions.create).toHaveBeenCalledTimes(2);
      const call1 = mockClient.chat.completions.create.mock.calls[0][0] as MockCreateArgs;
      const call2 = mockClient.chat.completions.create.mock.calls[1][0] as MockCreateArgs;
      expect(call1.stream_options).toEqual({ include_usage: true });
      expect(call2.stream_options).toBeUndefined();

      // Turn 2: skips stream_options directly (only 1 call)
      const res2 = asAssistant(await provider.send([{ role: "user", content: "Again" }]));
      expect(res2.content).toBe("Second turn");
      expect(mockClient.chat.completions.create).toHaveBeenCalledTimes(3);
      const call3 = mockClient.chat.completions.create.mock.calls[2][0] as MockCreateArgs;
      expect(call3.stream_options).toBeUndefined();
    });

    it("triggers stream_options fallback on nested error.param and does not retry on HTTP 500", async () => {
      const nestedErr = Object.assign(new Error("Bad Request"), {
        status: 400,
        error: { param: "stream_options", message: "Unsupported parameter" },
      });
      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create)
        .mockRejectedValueOnce(nestedErr)
        .mockResolvedValueOnce(mockStream([textChunk("OK", "stop")]));

      const provider = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const res = asAssistant(await provider.send([{ role: "user", content: "Hi" }]));
      expect(res.content).toBe("OK");
      expect(mockClient.chat.completions.create).toHaveBeenCalledTimes(2);

      // HTTP 500 mentioning stream_options must NOT trigger fallback
      const serverErr = Object.assign(new Error("Internal error near stream_options"), {
        status: 500,
      });
      const mockClient500 = createMockClient([], { throwOnCreate: serverErr });
      const provider500 = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider500 as any).client = mockClient500;

      await expect(provider500.send([{ role: "user", content: "Hi" }])).rejects.toMatchObject({
        agentError: { category: "server_error", statusCode: 500 },
      });
      expect(mockClient500.chat.completions.create).toHaveBeenCalledTimes(1);
    });

    it("supports non-streaming mode (stream: false) while emitting text, thinking, and tool calls to onText/streamingBus", async () => {
      const completionResponse = {
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: "Checking file now.",
              reasoning_content: "I should read package.json first.",
              tool_calls: [
                {
                  id: "call_ns_1",
                  type: "function",
                  function: { name: "read", arguments: '{"filePath":"package.json"}' },
                },
                {
                  id: "call_ns_bad",
                  type: "function",
                  function: { name: "bash", arguments: "{invalid" },
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 150,
          completion_tokens: 45,
          prompt_tokens_details: { cached_tokens: 50 },
          completion_tokens_details: { reasoning_tokens: 12 },
        },
      };

      const createMock = vi.fn().mockResolvedValueOnce(completionResponse);
      const mockClient = { chat: { completions: { create: createMock } } };

      const bus = new StreamingBus();
      const events: StreamingEvent[] = [];
      bus.on((e) => events.push(e));
      const textChunks: string[] = [];

      const provider = makeProvider({
        stream: false,
        reasoningEffort: "high",
        onText: (t) => textChunks.push(t),
        streamingBus: bus,
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      const msg = await provider.send([{ role: "user", content: "Inspect" }]);
      expect(createMock).toHaveBeenCalledTimes(1);
      const callArg = createMock.mock.calls[0][0] as MockCreateArgs;
      expect(callArg.stream).toBe(false);
      expect(callArg.stream_options).toBeUndefined();
      expect(callArg.reasoning_effort).toBe("high");

      expect(msg.role).toBe("assistant");
      if (msg.role === "assistant") {
        expect(msg.content).toBe("Checking file now.");
        expect(msg.reasoningContent).toBe("I should read package.json first.");
        expect(msg.finishReason).toBe("tool_calls");
        expect(msg.toolCalls).toEqual([
          { id: "call_ns_1", name: "read", args: { filePath: "package.json" } },
          {
            id: "call_ns_bad",
            name: "bash",
            args: { __parseError: "Invalid JSON arguments", __rawArguments: "{invalid" },
          },
        ]);
        expect(msg.usage).toEqual({
          inputTokens: 150,
          outputTokens: 45,
          cachedTokens: 50,
          reasoningTokens: 12,
        });
      }

      expect(textChunks).toEqual(["Checking file now."]);
      expect(events).toEqual([
        { type: "thinking_delta", text: "I should read package.json first." },
        { type: "text_delta", text: "Checking file now." },
        {
          type: "tool_call_delta",
          id: "call_ns_1",
          name: "read",
          argumentsDelta: '{"filePath":"package.json"}',
        },
        {
          type: "tool_call_delta",
          id: "call_ns_bad",
          name: "bash",
          argumentsDelta: "{invalid",
        },
      ]);
    });

    it("forwards reasoningEffort in streaming mode and omits reasoning_effort when unset", async () => {
      const mockClient = createMockClient([textChunk("Done", "stop")]);
      const withEffort = makeProvider({ reasoningEffort: "medium" });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (withEffort as any).client = mockClient;
      await withEffort.send([{ role: "user", content: "Think" }]);
      const arg1 = mockClient.chat.completions.create.mock.calls[0][0] as MockCreateArgs;
      expect(arg1.reasoning_effort).toBe("medium");

      const withoutEffort = makeProvider();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (withoutEffort as any).client = mockClient;
      await withoutEffort.send([{ role: "user", content: "Quick" }]);
      const arg2 = mockClient.chat.completions.create.mock.calls[1][0] as MockCreateArgs;
      expect("reasoning_effort" in arg2).toBe(false);
    });

    it("forwards responseFormat (json_object & json_schema) and supports live getResponseFormat/setResponseFormat", async () => {
      const mockClient = createMockClient([textChunk('{"ok":true}', "stop")]);
      const schemaFmt = {
        type: "json_schema" as const,
        name: "answer_schema",
        schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
        strict: true,
      };
      const provider = makeProvider({ responseFormat: schemaFmt });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      expect(provider.getResponseFormat()).toEqual(schemaFmt);
      await provider.send([{ role: "user", content: "Return JSON" }]);
      const arg1 = mockClient.chat.completions.create.mock.calls[0][0] as MockCreateArgs;
      expect(arg1.response_format).toEqual({
        type: "json_schema",
        json_schema: {
          name: "answer_schema",
          schema: schemaFmt.schema,
          strict: true,
        },
      });

      provider.setResponseFormat({ type: "json_object" });
      expect(provider.getResponseFormat()).toEqual({ type: "json_object" });
      await provider.send([{ role: "user", content: "Return JSON obj" }]);
      const arg2 = mockClient.chat.completions.create.mock.calls[1][0] as MockCreateArgs;
      expect(arg2.response_format).toEqual({ type: "json_object" });

      provider.setResponseFormat(undefined);
      expect(provider.getResponseFormat()).toBeUndefined();
      await provider.send([{ role: "user", content: "Plain" }]);
      const arg3 = mockClient.chat.completions.create.mock.calls[2][0] as MockCreateArgs;
      expect("response_format" in arg3).toBe(false);
    });

    it("falls back from json_schema to json_object on HTTP 400 (including alongside stream_options fallback) and resets on setModel", async () => {
      const streamOptsErr = Object.assign(new Error("400 Unsupported param: stream_options"), {
        status: 400,
      });
      const schemaErr = Object.assign(
        new Error("400 response_format type json_schema is not supported"),
        { status: 400 },
      );
      const mockClient = createMockClient([]);
      vi.mocked(mockClient.chat.completions.create)
        .mockRejectedValueOnce(streamOptsErr)
        .mockRejectedValueOnce(schemaErr)
        .mockResolvedValueOnce(mockStream([textChunk('{"ok":true}', "stop")]))
        .mockResolvedValueOnce(mockStream([textChunk('{"ok":true}', "stop")]))
        .mockResolvedValueOnce(mockStream([textChunk('{"ok":true}', "stop")]));

      const provider = makeProvider({
        responseFormat: {
          type: "json_schema",
          name: "res",
          schema: { type: "object" },
        },
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = mockClient;

      // Turn 1: drops stream_options on first 400, downgrades json_schema -> json_object on second 400
      const res1 = asAssistant(await provider.send([{ role: "user", content: "Go" }]));
      expect(res1.content).toBe('{"ok":true}');
      expect(mockClient.chat.completions.create).toHaveBeenCalledTimes(3);
      expect((mockClient.chat.completions.create.mock.calls[0][0] as MockCreateArgs).response_format).toMatchObject({
        type: "json_schema",
      });
      expect((mockClient.chat.completions.create.mock.calls[2][0] as MockCreateArgs).response_format).toEqual({
        type: "json_object",
      });

      // Turn 2: stays downgraded to json_object directly (1 call)
      await provider.send([{ role: "user", content: "Next" }]);
      expect(mockClient.chat.completions.create).toHaveBeenCalledTimes(4);
      expect((mockClient.chat.completions.create.mock.calls[3][0] as MockCreateArgs).response_format).toEqual({
        type: "json_object",
      });

      // After setModel(), json_schema is tried again
      provider.setModel("gpt-4.1");
      await provider.send([{ role: "user", content: "Retry schema" }]);
      expect((mockClient.chat.completions.create.mock.calls[4][0] as MockCreateArgs).response_format).toMatchObject({
        type: "json_schema",
      });
    });

    it("falls back from json_schema to json_object on HTTP 400 in non-streaming mode", async () => {
      const schemaErr = Object.assign(new Error("Invalid response_format"), { status: 400 });
      const createMock = vi
        .fn()
        .mockRejectedValueOnce(schemaErr)
        .mockResolvedValueOnce({
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: '{"a":1}' } }],
        });
      const provider = makeProvider({
        stream: false,
        responseFormat: { type: "json_schema", name: "ns_schema", schema: { type: "object" } },
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (provider as any).client = { chat: { completions: { create: createMock } } };

      const res = asAssistant(await provider.send([{ role: "user", content: "Go" }]));
      expect(res.content).toBe('{"a":1}');
      expect(createMock).toHaveBeenCalledTimes(2);
      expect((createMock.mock.calls[0][0] as MockCreateArgs).response_format).toMatchObject({
        type: "json_schema",
      });
      expect((createMock.mock.calls[1][0] as MockCreateArgs).response_format).toEqual({
        type: "json_object",
      });
    });

    it("classifies HTTP 400/413/422 context length errors as context_overflow (non-retryable) without misclassifying 401/429", async () => {
      const cases = [
        { status: 400, msg: "This model's maximum context length is 128000 tokens", code: undefined },
        { status: 413, msg: "Request too large for model", code: undefined },
        { status: 422, msg: "Unprocessable entity", code: "context_length_exceeded" },
      ];

      for (const tc of cases) {
        const apiErr = Object.assign(new Error(tc.msg), {
          status: tc.status,
          ...(tc.code ? { error: { code: tc.code, message: tc.msg } } : {}),
        });
        const mockClient = createMockClient([]);
        vi.mocked(mockClient.chat.completions.create).mockRejectedValueOnce(apiErr);
        const provider = makeProvider();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (provider as any).client = mockClient;

        try {
          await provider.send([{ role: "user", content: "Huge prompt" }]);
          expect.fail(`Expected HelmError for status ${tc.status}`);
        } catch (err) {
          expect(err).toBeInstanceOf(HelmError);
          const he = err as HelmError;
          expect(he.agentError.type).toBe("provider");
          if (he.agentError.type === "provider") {
            expect(he.agentError.category).toBe("context_overflow");
            expect(he.agentError.retryable).toBe(false);
            expect(he.agentError.statusCode).toBe(tc.status);
          }
        }
      }

      // 401/429 must still classify as auth_failure / rate_limit even if message mentions tokens
      for (const [status, expectedCat] of [
        [401, "auth_failure"],
        [429, "rate_limit"],
      ] as const) {
        const apiErr = Object.assign(new Error("prompt is too long"), { status });
        const mockClient = createMockClient([]);
        vi.mocked(mockClient.chat.completions.create).mockRejectedValueOnce(apiErr);
        const provider = makeProvider();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (provider as any).client = mockClient;

        try {
          await provider.send([{ role: "user", content: "Hi" }]);
          expect.fail("Expected HelmError");
        } catch (err) {
          expect(err).toBeInstanceOf(HelmError);
          const he = err as HelmError;
          if (he.agentError.type === "provider") {
            expect(he.agentError.category).toBe(expectedCat);
          }
        }
      }
    });
  });
});
