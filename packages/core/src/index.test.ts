import { describe, it, expect } from "vitest";
import {
  eventToString,
  JsonlJournal,
  type RunEvent,
  type Message,
  type ToolCall,
  type Provider,
  type Tool,
  type ToolExecutionContext,
} from "./index.js";

describe("@helm/core", () => {
  it("should export eventToString", () => {
    expect(typeof eventToString).toBe("function");
  });

  it("should export JsonlJournal", () => {
    expect(typeof JsonlJournal).toBe("function");
  });

  it("should re-export RunEvent as a type (compile-time check)", () => {
    const event: RunEvent = {
      type: "run:start",
      runId: "test",
      timestamp: 1,
    };
    expect(event.type).toBe("run:start");
  });

  it("should export Message as a type (compile-time check)", () => {
    const msg: Message = { role: "user", content: "hello" };
    expect(msg.role).toBe("user");
    const assistantMsg: Message = {
      role: "assistant",
      content: "done",
      reasoningContent: "step by step",
      thinkingSignature: "sig_abc123",
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cachedTokens: 20,
        cacheCreationTokens: 10,
        reasoningTokens: 15,
      },
      finishReason: "stop",
    };
    expect(assistantMsg.finishReason).toBe("stop");
    expect(assistantMsg.thinkingSignature).toBe("sig_abc123");
    expect(assistantMsg.usage?.cacheCreationTokens).toBe(10);
  });

  it("should export ToolCall as a type (compile-time check)", () => {
    const tc: ToolCall = { id: "1", name: "test", args: {} };
    expect(tc.name).toBe("test");
  });

  it("should export Provider as a type (compile-time check)", () => {
    const p: Provider = { send: async () => ({ role: "assistant", content: "" }) };
    expect(typeof p.send).toBe("function");
  });

  it("should export Tool and ToolExecutionContext as types (compile-time check)", async () => {
    const chunks: string[] = [];
    const ctx: ToolExecutionContext = {
      onOutput: ({ stream, text }) => chunks.push(`${stream}:${text}`),
    };
    const t: Tool = {
      name: "test",
      description: "a test tool",
      parameters: {},
      execute: async (_args, _signal, context) => {
        context?.onOutput?.({ stream: "stdout", text: "hi" });
        return "ok";
      },
    };
    expect(t.name).toBe("test");
    expect(await t.execute({}, undefined, ctx)).toBe("ok");
    expect(chunks).toEqual(["stdout:hi"]);
  });
});
