import { describe, it, expect } from "vitest";
import { ToolRuntime } from "./tool-runtime.js";
import { PermissionRuntime } from "./permission-runtime.js";
import type { Tool } from "@helm/core";
import { RiskLevel } from "@helm/core";

function makeEchoTool(): Tool {
  return {
    name: "echo",
    description: "echos input",
    parameters: { type: "object", properties: { text: { type: "string" } } },
    async execute(args: Record<string, unknown>) {
      return `echo: ${args.text}`;
    },
  };
}

describe("ToolRuntime", () => {
  it("registers a tool", () => {
    const rt = new ToolRuntime();
    rt.register(makeEchoTool());
    expect(rt.has("echo")).toBe(true);
  });

  it("throws on duplicate registration", () => {
    const rt = new ToolRuntime();
    rt.register(makeEchoTool());
    expect(() => rt.register(makeEchoTool())).toThrow("already registered");
  });

  it("lists registered tools", () => {
    const rt = new ToolRuntime();
    rt.register(makeEchoTool());
    rt.register({
      name: "add",
      description: "adds two numbers",
      parameters: {},
      async execute(args: Record<string, unknown>) {
        return String(Number(args.a) + Number(args.b));
      },
    });
    expect(rt.list()).toHaveLength(2);
    expect(rt.getToolNames()).toEqual(["echo", "add"]);
  });

  it("executes a tool by name", async () => {
    const rt = new ToolRuntime();
    rt.register(makeEchoTool());
    const result = await rt.execute("echo", { text: "hello" });
    expect(result).toBe("echo: hello");
  });

  it("returns error for unknown tool", async () => {
    const rt = new ToolRuntime();
    const result = await rt.execute("nonexistent", {});
    expect(result).toContain('unknown tool "nonexistent"');
  });

  it("returns error when tool throws", async () => {
    const rt = new ToolRuntime();
    rt.register({
      name: "explode",
      description: "always throws",
      parameters: {},
      async execute(_args: Record<string, unknown>) {
        throw new Error("boom");
      },
    });
    const result = await rt.execute("explode", {});
    expect(result).toBe("Error: boom");
  });
});

describe("ToolRuntime with PermissionRuntime", () => {
  it("executes when permission allows", async () => {
    const perm = new PermissionRuntime();
    perm.allow({ pattern: "echo", riskLevel: RiskLevel.LOW, description: "echo" });
    const rt = new ToolRuntime(perm);
    rt.register(makeEchoTool());
    const result = await rt.execute("echo", { text: "hi" });
    expect(result).toBe("echo: hi");
  });

  it("denies when permission disallows", async () => {
    const perm = new PermissionRuntime();
    // No allow rule → default deny
    const rt = new ToolRuntime(perm);
    rt.register(makeEchoTool());
    const result = await rt.execute("echo", { text: "hi" });
    expect(result).toContain("permission denied");
  });

  it("denies when tool is on denylist", async () => {
    const perm = new PermissionRuntime();
    perm.allow({ pattern: "echo", riskLevel: RiskLevel.LOW, description: "echo" });
    perm.deny({ pattern: "echo", riskLevel: RiskLevel.CRITICAL, description: "blocked" });
    const rt = new ToolRuntime(perm);
    rt.register(makeEchoTool());
    const result = await rt.execute("echo", { text: "hi" });
    expect(result).toContain("permission denied");
  });

  it("allows all tools when no PermissionRuntime (backward compat)", async () => {
    const rt = new ToolRuntime(); // no PermissionRuntime
    rt.register(makeEchoTool());
    const result = await rt.execute("echo", { text: "hi" });
    expect(result).toBe("echo: hi");
  });

  it("rethrows ABORT_ERR errors for cancellation handling", async () => {
    const rt = new ToolRuntime();
    rt.register({
      name: "abortable",
      description: "throws Node ABORT_ERR",
      parameters: {},
      async execute() {
        const err = new Error("operation aborted") as NodeJS.ErrnoException;
        err.code = "ABORT_ERR";
        throw err;
      },
    });
    await expect(rt.execute("abortable", {})).rejects.toMatchObject({ code: "ABORT_ERR" });
  });
});

describe("ToolRuntime timeout guard", () => {
  it("supports constructor option and setDefaultTimeout/getDefaultTimeout validation", () => {
    const rt = new ToolRuntime(undefined, undefined, { defaultTimeoutMs: 500 });
    expect(rt.getDefaultTimeout()).toBe(500);

    rt.setDefaultTimeout(1000);
    expect(rt.getDefaultTimeout()).toBe(1000);

    rt.setDefaultTimeout(undefined);
    expect(rt.getDefaultTimeout()).toBeUndefined();

    expect(() => rt.setDefaultTimeout(0)).toThrow("positive finite number");
    expect(() => rt.setDefaultTimeout(-10)).toThrow("positive finite number");
    expect(() => rt.setDefaultTimeout(NaN)).toThrow("positive finite number");
    expect(() => new ToolRuntime(undefined, undefined, { defaultTimeoutMs: Infinity })).toThrow(
      "positive finite number",
    );
  });

  it("allows fast tools to complete normally before timeout", async () => {
    const rt = new ToolRuntime(undefined, undefined, { defaultTimeoutMs: 500 });
    rt.register(makeEchoTool());
    expect(await rt.execute("echo", { text: "fast" })).toBe("echo: fast");
  });

  it("aborts a slow tool via linked AbortSignal and returns a clean timeout error", async () => {
    let observedAbort = false;
    const rt = new ToolRuntime();
    rt.setDefaultTimeout(60);
    rt.register({
      name: "slow_abortable",
      description: "waits until aborted",
      parameters: {},
      async execute(_args, signal) {
        return await new Promise<string>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              observedAbort = true;
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            },
            { once: true },
          );
        });
      },
    });

    const result = await rt.execute("slow_abortable", {});
    expect(result).toBe('Error: tool "slow_abortable" timed out after 60ms');
    expect(observedAbort).toBe(true);
  });

  it("returns timeout error even if a hung tool completely ignores AbortSignal", async () => {
    const rt = new ToolRuntime(undefined, undefined, { defaultTimeoutMs: 50 });
    rt.register({
      name: "completely_hung",
      description: "never resolves",
      parameters: {},
      execute() {
        return new Promise<string>(() => {});
      },
    });

    const t0 = Date.now();
    const result = await rt.execute("completely_hung", {});
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(result).toBe('Error: tool "completely_hung" timed out after 50ms');
  });

  it("rethrows external AbortSignal cancellation instead of misreporting timeout", async () => {
    const rt = new ToolRuntime(undefined, undefined, { defaultTimeoutMs: 5000 });
    rt.register({
      name: "waiter",
      description: "respects signal",
      parameters: {},
      execute(_args, signal) {
        return new Promise<string>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              const err = new Error("user cancelled");
              err.name = "AbortError";
              reject(err);
            },
            { once: true },
          );
        });
      },
    });

    const ac = new AbortController();
    setTimeout(() => ac.abort("cancelled by user"), 30);
    await expect(rt.execute("waiter", {}, ac.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("supports per-call timeoutMs override", async () => {
    const rt = new ToolRuntime(); // default unset
    rt.register({
      name: "hung_override",
      description: "never resolves",
      parameters: {},
      execute() {
        return new Promise<string>(() => {});
      },
    });

    const res = await rt.execute("hung_override", {}, undefined, { timeoutMs: 40 });
    expect(res).toBe('Error: tool "hung_override" timed out after 40ms');
  });

  it("forwards onOutput callback via ToolExecutionContext with and without timeout and isolates observer errors", async () => {
    const rt = new ToolRuntime();
    rt.register({
      name: "streamer",
      description: "emits output chunks",
      parameters: {},
      async execute(_args, _signal, context) {
        context?.onOutput?.({ stream: "stdout", text: "part1" });
        context?.onOutput?.({ stream: "stderr", text: "err1" });
        return "done";
      },
    });

    // Without timeout
    const chunks1: Array<{ stream: string; text: string }> = [];
    const r1 = await rt.execute("streamer", {}, undefined, {
      onOutput: (c) => chunks1.push(c),
    });
    expect(r1).toBe("done");
    expect(chunks1).toEqual([
      { stream: "stdout", text: "part1" },
      { stream: "stderr", text: "err1" },
    ]);

    // With timeout enabled
    const chunks2: Array<{ stream: string; text: string }> = [];
    const r2 = await rt.execute("streamer", {}, undefined, {
      timeoutMs: 1000,
      onOutput: (c) => chunks2.push(c),
    });
    expect(r2).toBe("done");
    expect(chunks2).toEqual(chunks1);

    // Throwing observer does not break tool execution
    const r3 = await rt.execute("streamer", {}, undefined, {
      onOutput: () => {
        throw new Error("observer boom");
      },
    });
    expect(r3).toBe("done");
  });
});
