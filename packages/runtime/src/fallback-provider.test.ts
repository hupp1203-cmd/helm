import { describe, it, expect, vi } from "vitest";
import type { Provider } from "@helm/core";
import { FallbackProvider } from "./fallback-provider.js";

describe("FallbackProvider", () => {
  it("falls back to secondary provider and forwards setTools", async () => {
    const setToolsA = vi.fn();
    const setToolsB = vi.fn();
    const p1: Provider = {
      setTools: setToolsA,
      async send() {
        throw new Error("primary down");
      },
    };
    const p2: Provider = {
      setTools: setToolsB,
      async send() {
        return { role: "assistant", content: "from backup" };
      },
    };
    const onFallback = vi.fn();
    const fb = new FallbackProvider([p1, p2], { onFallback });

    const tools = [{ name: "t", description: "d", parameters: { type: "object" } }];
    fb.setTools(tools);
    expect(setToolsA).toHaveBeenCalledWith(tools);
    expect(setToolsB).toHaveBeenCalledWith(tools);

    const res = await fb.send([{ role: "user", content: "hi" }]);
    expect(res.content).toBe("from backup");
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback.mock.calls[0]?.[0]).toMatchObject({ fromIndex: 0, toIndex: 1 });
  });

  it("rethrows AbortError immediately without falling back", async () => {
    const sendBackup = vi.fn(async () => ({ role: "assistant" as const, content: "should not run" }));
    const p1: Provider = {
      async send() {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      },
    };
    const p2: Provider = { send: sendBackup };
    const fb = new FallbackProvider([p1, p2]);

    await expect(fb.send([{ role: "user", content: "hi" }])).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(sendBackup).not.toHaveBeenCalled();
  });

  it("throws when constructed with empty providers array", () => {
    expect(() => new FallbackProvider([])).toThrow(/at least one provider/);
  });

  it("forwards getModel/setModel to primary and setMaxTokens to all wrapped providers", () => {
    let m1 = "primary-m";
    let m2 = "backup-m";
    let t1 = 4096;
    let t2 = 4096;
    const p1 = {
      getModel: () => m1,
      setModel: (m: string) => { m1 = m; },
      getMaxTokens: () => t1,
      setMaxTokens: (n: number) => { t1 = n; },
      async send() { return { role: "assistant" as const, content: "ok" }; },
    };
    const p2 = {
      getModel: () => m2,
      setModel: (m: string) => { m2 = m; },
      getMaxTokens: () => t2,
      setMaxTokens: (n: number) => { t2 = n; },
      async send() { return { role: "assistant" as const, content: "ok" }; },
    };
    const fb = new FallbackProvider([p1, p2]);
    expect(fb.getModel()).toBe("primary-m");
    fb.setModel("next-m");
    expect(m1).toBe("next-m");
    expect(m2).toBe("backup-m");
    expect(fb.getMaxTokens()).toBe(4096);
    fb.setMaxTokens(16384);
    expect(t1).toBe(16384);
    expect(t2).toBe(16384);
  });

  it("short-circuits pre-aborted signals and isolates throwing onFallback callbacks", async () => {
    const send1 = vi.fn(async () => ({ role: "assistant" as const, content: "p1" }));
    const fb1 = new FallbackProvider([{ send: send1 }]);
    const ac = new AbortController();
    ac.abort();
    await expect(fb1.send([{ role: "user", content: "hi" }], ac.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(send1).not.toHaveBeenCalled();

    const fb2 = new FallbackProvider(
      [
        { async send() { throw new Error("fail"); } },
        { async send() { return { role: "assistant", content: "recovered" }; } },
      ],
      {
        onFallback() {
          throw new Error("observer boom");
        },
      },
    );
    const res = await fb2.send([{ role: "user", content: "hi" }]);
    expect(res.content).toBe("recovered");
  });

  it("tracks getLastUsedIndex() and getLastUsedProvider() across primary and fallback successes", async () => {
    let failPrimary = true;
    const p1: Provider = {
      async send() {
        if (failPrimary) throw new Error("p1 unavailable");
        return { role: "assistant", content: "from p1" };
      },
    };
    const p2: Provider = {
      async send() {
        return { role: "assistant", content: "from p2" };
      },
    };

    const fb = new FallbackProvider([p1, p2]);
    // Initially points to primary
    expect(fb.getLastUsedIndex()).toBe(0);
    expect(fb.getLastUsedProvider()).toBe(p1);

    // Fallback succeeds -> index becomes 1
    const r1 = await fb.send([{ role: "user", content: "first" }]);
    expect(r1.content).toBe("from p2");
    expect(fb.getLastUsedIndex()).toBe(1);
    expect(fb.getLastUsedProvider()).toBe(p2);

    // Primary recovers -> index updates back to 0
    failPrimary = false;
    const r2 = await fb.send([{ role: "user", content: "second" }]);
    expect(r2.content).toBe("from p1");
    expect(fb.getLastUsedIndex()).toBe(0);
    expect(fb.getLastUsedProvider()).toBe(p1);
  });

  it("respects shouldFallback predicate and rethrows non-fallback errors without calling backup", async () => {
    const sendBackup = vi.fn(async () => ({ role: "assistant" as const, content: "backup" }));
    const onFallback = vi.fn();
    const authErr = Object.assign(new Error("invalid api key"), { code: "AUTH" });
    const p1: Provider = {
      async send() {
        throw authErr;
      },
    };
    const p2: Provider = { send: sendBackup };

    const fb = new FallbackProvider([p1, p2], {
      onFallback,
      shouldFallback: (err, index) => {
        expect(index).toBe(0);
        return (err as { code?: string })?.code !== "AUTH";
      },
    });

    await expect(fb.send([{ role: "user", content: "hi" }])).rejects.toBe(authErr);
    expect(sendBackup).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
    expect(fb.getLastUsedIndex()).toBe(0);
  });

  it("forwards getRawModel, getContextWindowHint, promptCaching, responseFormat, and streamingBus", () => {
    let cache1 = false;
    let cache2 = false;
    let fmt1: unknown = undefined;
    let fmt2: unknown = undefined;
    let bus1: unknown = undefined;
    let bus2: unknown = undefined;

    const p1 = {
      getRawModel: () => "hy4-flash[1m]",
      getContextWindowHint: () => 1_000_000,
      getPromptCaching: () => cache1,
      setPromptCaching: (v: boolean) => { cache1 = v; },
      getResponseFormat: () => fmt1,
      setResponseFormat: (f: unknown) => { fmt1 = f; },
      setStreamingBus: (b: unknown) => { bus1 = b; },
      async send() { return { role: "assistant" as const, content: "ok" }; },
    };
    const p2 = {
      getRawModel: () => "backup-model",
      getContextWindowHint: () => 128_000,
      getPromptCaching: () => cache2,
      setPromptCaching: (v: boolean) => { cache2 = v; },
      getResponseFormat: () => fmt2,
      setResponseFormat: (f: unknown) => { fmt2 = f; },
      setStreamingBus: (b: unknown) => { bus2 = b; },
      async send() { return { role: "assistant" as const, content: "ok" }; },
    };

    const fb = new FallbackProvider([p1, p2]);
    expect(fb.getRawModel()).toBe("hy4-flash[1m]");
    expect(fb.getContextWindowHint()).toBe(1_000_000);
    expect(fb.getPromptCaching()).toBe(false);

    fb.setPromptCaching(true);
    expect(fb.getPromptCaching()).toBe(true);
    expect(cache1).toBe(true);
    expect(cache2).toBe(true);

    const schemaFmt = { type: "json_object" };
    fb.setResponseFormat(schemaFmt);
    expect(fb.getResponseFormat()).toEqual(schemaFmt);
    expect(fmt1).toEqual(schemaFmt);
    expect(fmt2).toEqual(schemaFmt);

    const mockBus = { emit: vi.fn() };
    fb.setStreamingBus(mockBus);
    expect(bus1).toBe(mockBus);
    expect(bus2).toBe(mockBus);
  });
});
