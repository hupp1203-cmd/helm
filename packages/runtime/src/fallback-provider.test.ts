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
});
