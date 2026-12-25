import { describe, it, expect, vi } from "vitest";
import { probeProvider } from "./probe.js";

describe("probeProvider", () => {
  it("probes OpenAI-compatible presets with max_tokens=1, stream=false, Bearer auth, and [1m] normalization", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ id: "cmpl_1", choices: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const result = await probeProvider({
      provider: "openai",
      apiKey: "sk-openai-super-secret",
      model: "gpt-4.1-mini[1m]",
      fetchFn,
    });

    expect(result.ok).toBe(true);
    expect(result.provider).toBe("openai");
    expect(result.protocol).toBe("openai");
    expect(result.model).toBe("gpt-4.1-mini");
    expect(result.requestedModel).toBe("gpt-4.1-mini[1m]");
    expect(result.baseUrl).toBe("https://api.openai.com/v1");
    expect(result.statusCode).toBe(200);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(result)).not.toContain("sk-openai-super-secret");

    expect(calls[0]?.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(calls[0]?.headers["Authorization"]).toBe("Bearer sk-openai-super-secret");
    expect(calls[0]?.body).toEqual({
      model: "gpt-4.1-mini",
      max_tokens: 1,
      messages: [{ role: "user", content: "ping" }],
      stream: false,
    });
  });

  it("probes Anthropic (x-api-key) and CloudBase Anthropic (Bearer) with anthropic-version header", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ id: "msg_1", content: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const antRes = await probeProvider({
      provider: "anthropic",
      apiKey: "sk-ant-key-1234",
      model: "claude-sonnet-4[200k]",
      fetchFn,
    });
    expect(antRes.ok).toBe(true);
    expect(antRes.protocol).toBe("anthropic");
    expect(antRes.model).toBe("claude-sonnet-4");
    expect(antRes.requestedModel).toBe("claude-sonnet-4[200k]");
    expect(calls[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]?.headers["x-api-key"]).toBe("sk-ant-key-1234");
    expect(calls[0]?.headers["Authorization"]).toBeUndefined();
    expect(calls[0]?.headers["anthropic-version"]).toBe("2023-06-01");

    const cbRes = await probeProvider({
      provider: "cloudbase-anthropic",
      env: { CLOUDBASE_API_KEY: "cb-secret-jwt-9999", CLOUDBASE_ENV_ID: "env-42" },
      model: "hy4-flash[1m]",
      fetchFn,
    });
    expect(cbRes.ok).toBe(true);
    expect(cbRes.protocol).toBe("anthropic");
    expect(cbRes.model).toBe("hy4-flash");
    expect(cbRes.requestedModel).toBe("hy4-flash[1m]");
    expect(calls[1]?.url).toBe("https://env-42.api.tcloudbasegateway.com/v1/ai/cloudbase/v1/messages");
    expect(calls[1]?.headers["Authorization"]).toBe("Bearer cb-secret-jwt-9999");
    expect(calls[1]?.headers["x-api-key"]).toBeUndefined();
    expect(calls[1]?.headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("classifies 401/403 auth failures and redacts echoed secrets in error bodies", async () => {
    const secret = "sk-secret-value-xyz987";
    const fetch401 = vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: {
            message: `Invalid key ${secret} with header Authorization: Bearer ${secret}`,
          },
        }),
        { status: 401, statusText: "Unauthorized" },
      ),
    ) as unknown as typeof fetch;

    const r401 = await probeProvider({
      provider: "deepseek",
      apiKey: secret,
      fetchFn: fetch401,
    });
    expect(r401.ok).toBe(false);
    expect(r401.statusCode).toBe(401);
    expect(r401.errorCategory).toBe("auth_failure");
    expect(r401.hint).toContain("API key");
    expect(r401.error).toContain("[REDACTED]");
    expect(JSON.stringify(r401)).not.toContain(secret);

    const fetch403 = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: "Forbidden" } }), { status: 403 }),
    ) as unknown as typeof fetch;
    const r403 = await probeProvider({
      provider: "anthropic",
      apiKey: "sk-ant-forbidden",
      fetchFn: fetch403,
    });
    expect(r403.ok).toBe(false);
    expect(r403.statusCode).toBe(403);
    expect(r403.errorCategory).toBe("auth_failure");
    expect(JSON.stringify(r403)).not.toContain("sk-ant-forbidden");
  });

  it("handles timeout, network errors, and missing config gracefully without throwing", async () => {
    const hangingFetch = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
          });
        }),
    ) as unknown as typeof fetch;

    const timeoutRes = await probeProvider({
      provider: "ollama",
      timeoutMs: 30,
      fetchFn: hangingFetch,
    });
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.errorCategory).toBe("timeout");
    expect(timeoutRes.error).toContain("30ms");

    const networkFetch = vi.fn(async () => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    }) as unknown as typeof fetch;
    const netRes = await probeProvider({
      provider: "ollama",
      fetchFn: networkFetch,
    });
    expect(netRes.ok).toBe(false);
    expect(netRes.errorCategory).toBe("network");
    expect(netRes.hint).toContain("--base-url");

    const configRes = await probeProvider({
      provider: "anthropic",
      env: {},
      fetchFn: networkFetch,
    });
    expect(configRes.ok).toBe(false);
    expect(configRes.errorCategory).toBe("config");
    expect(configRes.error).toContain("ANTHROPIC_API_KEY");
  });

  it("probes Google gemini preset via OpenAI-compatible endpoint with GOOGLE_API_KEY fallback and [1m] normalization", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ id: "cmpl_gem", choices: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const res = await probeProvider({
      provider: "gemini",
      env: { GOOGLE_API_KEY: "AIza-secret-probe" },
      model: "gemini-2.5-pro[1m]",
      fetchFn,
    });
    expect(res.ok).toBe(true);
    expect(res.provider).toBe("gemini");
    expect(res.protocol).toBe("openai");
    expect(res.model).toBe("gemini-2.5-pro");
    expect(res.requestedModel).toBe("gemini-2.5-pro[1m]");
    expect(res.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    expect(JSON.stringify(res)).not.toContain("AIza-secret-probe");
    expect(calls[0]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    expect(calls[0]?.headers["Authorization"]).toBe("Bearer AIza-secret-probe");
    expect(calls[0]?.body.model).toBe("gemini-2.5-pro");
  });
});
