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
});
