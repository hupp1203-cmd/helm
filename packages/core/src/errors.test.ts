import { describe, it, expect } from "vitest";
import {
  HelmError,
  classifyAgentError,
  isContextLengthError,
  providerError,
  toolError,
  harnessError,
  type AgentError,
  type ProviderError,
  type ToolError,
  type HarnessError,
} from "./errors.js";

describe("AgentError taxonomy", () => {
  it("HelmError wraps a provider AgentError", () => {
    const ae: ProviderError = {
      type: "provider",
      category: "rate_limit",
      message: "too many requests",
      retryable: true,
      statusCode: 429,
    };
    const err = new HelmError(ae);
    expect(err.name).toBe("HelmError");
    expect(err.agentError).toBe(ae);
    expect(err.message).toBe("too many requests");
  });

  it("HelmError wraps a tool AgentError", () => {
    const ae: ToolError = {
      type: "tool",
      category: "tool_error",
      message: "division by zero",
      retryable: false,
      toolName: "calculator",
    };
    const err = new HelmError(ae);
    expect(err.agentError.type).toBe("tool");
    expect(err.agentError.retryable).toBe(false);
  });

  it("HelmError wraps a harness AgentError", () => {
    const ae: HarnessError = {
      type: "harness",
      category: "journal_write_failure",
      message: "disk full",
      retryable: false,
    };
    const err = new HelmError(ae);
    expect(err.agentError.type).toBe("harness");
  });
});

describe("classifyAgentError", () => {
  it("returns structured payload from HelmError", () => {
    const err = new HelmError({
      type: "provider",
      category: "network",
      message: "connection refused",
      retryable: true,
    });
    const result = classifyAgentError(err);
    expect(result.type).toBe("provider");
    expect(result.category).toBe("network");
    expect(result.retryable).toBe(true);
  });

  it("classifies AbortError as harness/internal", () => {
    const err = new Error("aborted");
    err.name = "AbortError";
    const result = classifyAgentError(err);
    expect(result.type).toBe("harness");
    expect(result.category).toBe("internal");
    expect(result.retryable).toBe(false);
  });

  it("classifies unknown Error as provider/unknown", () => {
    const err = new Error("something broke");
    const result = classifyAgentError(err);
    expect(result.type).toBe("provider");
    expect(result.category).toBe("unknown");
    expect(result.retryable).toBe(false);
  });

  it("classifies non-Error throw as provider/unknown", () => {
    const result = classifyAgentError("just a string");
    expect(result.type).toBe("provider");
    expect(result.category).toBe("unknown");
    expect(result.message).toBe("just a string");
    expect(result.retryable).toBe(false);
  });
});

describe("providerError helper", () => {
  it("sets retryable=true for rate_limit", () => {
    const err = providerError("rate_limit", "slow down", 429);
    const ae = err.agentError;
    expect(ae.retryable).toBe(true);
    expect(ae.type).toBe("provider");
    if (ae.type === "provider") {
      expect(ae.statusCode).toBe(429);
    }
  });

  it("sets retryable=true for server_error", () => {
    const err = providerError("server_error", "internal", 500);
    expect(err.agentError.retryable).toBe(true);
  });

  it("sets retryable=true for network", () => {
    const err = providerError("network", "ECONNREFUSED");
    expect(err.agentError.retryable).toBe(true);
  });

  it("sets retryable=true for timeout", () => {
    const err = providerError("timeout", "timed out");
    expect(err.agentError.retryable).toBe(true);
  });

  it("sets retryable=false for auth_failure", () => {
    const err = providerError("auth_failure", "invalid key", 401);
    expect(err.agentError.retryable).toBe(false);
  });

  it("sets retryable=false for unknown", () => {
    const err = providerError("unknown", "???");
    expect(err.agentError.retryable).toBe(false);
  });

  it("propagates cause on providerError, toolError, and harnessError", () => {
    const root = new Error("root cause");
    const pErr = providerError("network", "net fail", undefined, root);
    expect(pErr.cause).toBe(root);

    const tErr = toolError("tool_timeout", "timed out", "bash", true, root);
    expect(tErr.agentError).toEqual({
      type: "tool",
      category: "tool_timeout",
      message: "timed out",
      retryable: true,
      toolName: "bash",
    });
    expect(tErr.cause).toBe(root);

    const hErr = harnessError("max_turns", "limit reached", false, root);
    expect(hErr.agentError).toEqual({
      type: "harness",
      category: "max_turns",
      message: "limit reached",
      retryable: false,
    });
    expect(hErr.cause).toBe(root);
  });

  it("does not trust forged Error with name HelmError missing agentError", () => {
    const forged = new Error("fake");
    forged.name = "HelmError";
    const result = classifyAgentError(forged);
    expect(result.type).toBe("provider");
    expect(result.category).toBe("unknown");
    expect(result.message).toBe("fake");
  });

  it("sets retryable=false for context_overflow", () => {
    const err = providerError("context_overflow", "prompt too long", 400);
    expect(err.agentError.type).toBe("provider");
    expect(err.agentError.category).toBe("context_overflow");
    expect(err.agentError.retryable).toBe(false);
    if (err.agentError.type === "provider") {
      expect(err.agentError.statusCode).toBe(400);
    }
  });
});

describe("isContextLengthError", () => {
  it("returns true for structured provider/context_overflow errors", () => {
    expect(isContextLengthError(providerError("context_overflow", "overflow", 400))).toBe(true);
    expect(
      isContextLengthError(
        new HelmError({
          type: "provider",
          category: "context_overflow",
          message: "custom message",
          retryable: false,
        }),
      ),
    ).toBe(true);
  });

  it("matches canonical context-overflow message patterns on Error, string, and HTTP 400/413/422 HelmError", () => {
    const samples = [
      "Error code: context_length_exceeded",
      "This model's maximum context length is 128000 tokens.",
      "prompt is too long: 210000 tokens > 200000 maximum",
      "Input is too long for requested model",
      "Request too large for model",
      "The request exceeds the maximum number of tokens allowed",
      "Too many tokens in request",
      "The context window has been exceeded",
      "Context window limit reached",
      "Context window overflow occurred",
      "Context window is full",
      "Token limit exceeded for this model",
      "Maximum prompt length reached",
      "Please reduce the length of the messages.",
    ];
    for (const msg of samples) {
      expect(isContextLengthError(msg), `string: ${msg}`).toBe(true);
      expect(isContextLengthError(new Error(msg)), `Error: ${msg}`).toBe(true);
      expect(isContextLengthError(providerError("unknown", msg, 400)), `400: ${msg}`).toBe(true);
      expect(isContextLengthError(providerError("unknown", msg, 413)), `413: ${msg}`).toBe(true);
    }
  });

  it("excludes auth_failure, rate_limit, 401/403/429 status errors, non-provider errors, and unrelated messages", () => {
    // Structured categories / status codes must NOT match even if message mentions tokens
    expect(isContextLengthError(providerError("auth_failure", "prompt is too long", 401))).toBe(false);
    expect(isContextLengthError(providerError("rate_limit", "too many tokens per minute", 429))).toBe(false);
    expect(isContextLengthError(providerError("unknown", "prompt is too long", 401))).toBe(false);
    expect(isContextLengthError(providerError("unknown", "prompt is too long", 403))).toBe(false);
    expect(isContextLengthError(providerError("unknown", "too many tokens", 429))).toBe(false);

    // Raw SDK-style error objects carrying status 401/403/429
    const raw401 = Object.assign(new Error("prompt is too long"), { status: 401 });
    const raw403 = Object.assign(new Error("request too large"), { status: 403 });
    const raw429 = Object.assign(new Error("too many tokens"), { statusCode: 429 });
    expect(isContextLengthError(raw401)).toBe(false);
    expect(isContextLengthError(raw403)).toBe(false);
    expect(isContextLengthError(raw429)).toBe(false);

    // Non-provider errors
    const abortErr = new Error("prompt is too long");
    abortErr.name = "AbortError";
    expect(isContextLengthError(abortErr)).toBe(false);
    expect(isContextLengthError(toolError("tool_error", "prompt is too long", "read"))).toBe(false);
    expect(isContextLengthError(harnessError("budget_exhausted", "too many tokens"))).toBe(false);

    // Unrelated provider errors
    expect(isContextLengthError(new Error("connection reset by peer"))).toBe(false);
    expect(isContextLengthError(providerError("server_error", "internal server error", 500))).toBe(false);
  });
});
