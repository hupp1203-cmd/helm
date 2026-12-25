import { describe, it, expect } from "vitest";
import { SkillRegistry } from "./registry.js";
import { createBuiltinSkills, createCostSkill, createHistorySkill } from "./builtins.js";
import type { BuiltinDeps } from "./builtins.js";
import type { SkillContext } from "./types.js";

function makeDeps(overrides: Partial<BuiltinDeps> = {}): BuiltinDeps {
  const registry = new SkillRegistry();
  return {
    getToolNames: () => ["read", "write", "bash"],
    getMessageCount: () => 5,
    getTurnCount: () => 3,
    providerName: "test-provider",
    journalPath: "/tmp/test.jsonl",
    getPlugins: () => [{ name: "my-plugin", version: "1.0.0", toolCount: 2 }],
    clearMessages: () => 4,
    close: () => {},
    registry,
    ...overrides,
  };
}

function makeCtx(): SkillContext {
  return {
    tools: new Map(),
    messages: [],
    addMessage: () => {},
    runId: "test",
  };
}

describe("builtin skills", () => {
  it("/help lists all registered skills", async () => {
    const deps = makeDeps();
    const skills = createBuiltinSkills(deps);
    for (const s of skills) deps.registry.register(s);

    const result = await deps.registry.execute("help", "", makeCtx());
    expect(result).toContain("/help");
    expect(result).toContain("/tools");
    expect(result).toContain("/clear");
    expect(result).toContain("/exit");
    expect(result).toContain("/stats");
    expect(result).toContain("/plugins");
    expect(result).toContain("/usage");
    expect(result).toContain("/cost");
    expect(result).toContain("/history");
  });

  it("/tools lists all tool names", async () => {
    const deps = makeDeps();
    const skills = createBuiltinSkills(deps);
    for (const s of skills) deps.registry.register(s);

    const result = await deps.registry.execute("tools", "", makeCtx());
    expect(result).toContain("read");
    expect(result).toContain("write");
    expect(result).toContain("bash");
    expect(result).toContain("Tools (3)");
  });

  it("/clear clears messages", async () => {
    const deps = makeDeps();
    const skills = createBuiltinSkills(deps);
    for (const s of skills) deps.registry.register(s);

    const result = await deps.registry.execute("clear", "", makeCtx());
    expect(result).toContain("cleared");
    expect(result).toContain("4 messages removed");
  });

  it("/exit calls close", async () => {
    let closed = false;
    const deps = makeDeps({ close: () => { closed = true; } });
    const skills = createBuiltinSkills(deps);
    for (const s of skills) deps.registry.register(s);

    const result = await deps.registry.execute("exit", "", makeCtx());
    expect(result).toBe("Goodbye.");
    expect(closed).toBe(true);
  });

  it("/stats shows session info", async () => {
    const deps = makeDeps();
    const skills = createBuiltinSkills(deps);
    for (const s of skills) deps.registry.register(s);

    const result = await deps.registry.execute("stats", "", makeCtx());
    expect(result).toContain("Messages: 5");
    expect(result).toContain("Turns:    3");
    expect(result).toContain("Provider: test-provider");
  });

  it("/plugins lists loaded plugins", async () => {
    const deps = makeDeps();
    const skills = createBuiltinSkills(deps);
    for (const s of skills) deps.registry.register(s);

    const result = await deps.registry.execute("plugins", "", makeCtx());
    expect(result).toContain("my-plugin");
    expect(result).toContain("v1.0.0");
    expect(result).toContain("2 tools");
  });

  it("/plugins shows none when empty", async () => {
    const deps = makeDeps({ getPlugins: () => [] });
    const skills = createBuiltinSkills(deps);
    for (const s of skills) deps.registry.register(s);

    const result = await deps.registry.execute("plugins", "", makeCtx());
    expect(result).toContain("No plugins");
  });

  it("/help includes extraCommands without duplicating registered skills", async () => {
    const deps = makeDeps({
      extraCommands: [
        { name: "rewind", description: "Rewind to a checkpoint" },
        { name: "help", description: "Duplicate should be skipped" },
      ],
    });
    for (const s of createBuiltinSkills(deps)) deps.registry.register(s);
    const result = await deps.registry.execute("help", "", makeCtx());
    expect(result).toContain("/rewind");
    expect(result.match(/\/help\b/g)?.length).toBe(1);
  });

  it("/hooks supports trust and untrust subcommands", async () => {
    const trusted: string[] = [];
    const deps = makeDeps({
      trustHook: (cmd) => trusted.push(cmd),
      untrustHook: (cmd) => {
        const idx = trusted.indexOf(cmd);
        if (idx === -1) return false;
        trusted.splice(idx, 1);
        return true;
      },
    });
    for (const s of createBuiltinSkills(deps)) deps.registry.register(s);

    expect(await deps.registry.execute("hooks", "trust ./safe.sh", makeCtx())).toContain("Trusted");
    expect(trusted).toEqual(["./safe.sh"]);
    expect(await deps.registry.execute("hooks", "untrust ./safe.sh", makeCtx())).toContain("Revoked");
    expect(await deps.registry.execute("hooks", "untrust ./safe.sh", makeCtx())).toContain("not in trust");
  });

  it("/memory defaults to list and preserves multiline import", async () => {
    let imported = "";
    const fakeStore = {
      summary: () => ({ instructions: 1, auto: 2, rules: 0, totalLines: 10, errors: 0 }),
      importAll: (content: string) => { imported = content; },
    };
    const deps = makeDeps({ getMemoryStore: () => fakeStore as any });
    for (const s of createBuiltinSkills(deps)) deps.registry.register(s);

    expect(await deps.registry.execute("memory", "", makeCtx())).toContain("Memory summary:");
    await deps.registry.execute("memory", "import line1\n\nline2", makeCtx());
    expect(imported).toBe("line1\n\nline2");
  });

  it("/stats shows accurate StreamingBus char labels (not tokens) and real API token totals when provided", async () => {
    const { StreamingBus } = await import("@helm/core");
    const bus = new StreamingBus();
    bus.emit({ type: "text_delta", text: "Hello world" }); // 11 chars
    bus.emit({ type: "thinking_delta", text: "Let me think..." }); // 15 chars
    bus.emit({ type: "tool_call_delta", id: "1", name: "read", argumentsDelta: "{}" });
    bus.emit({ type: "tool_call_delta", id: "1", name: "read", argumentsDelta: "}" });

    const deps = makeDeps({
      getStreamingBus: () => bus,
      getTokenUsage: () => ({
        inputTokens: 8000,
        outputTokens: 1200,
        cachedTokens: 6000,
        reasoningTokens: 900,
      }),
    });
    for (const s of createBuiltinSkills(deps)) deps.registry.register(s);

    const result = await deps.registry.execute("stats", "", makeCtx());
    // Accurate StreamingBus char labels (NOT misleading "Text tokens" / "Thinking tokens")
    expect(result).toContain("Text chars:       11");
    expect(result).toContain("Tool call deltas: 2");
    expect(result).toContain("Thinking chars:   15");
    expect(result).not.toContain("Text tokens:");
    expect(result).not.toContain("Thinking tokens:");
    // Real API token section
    expect(result).toContain("API tokens:");
    expect(result).toContain("Input tokens:     8000 (cached: 6000, 75.0%)");
    expect(result).toContain("Output tokens:    1200");
    expect(result).toContain("Reasoning tokens: 900");
  });

  it("/stats omits reasoning line when reasoningTokens is 0 and omits API tokens when getTokenUsage returns undefined", async () => {
    const depsNoUsage = makeDeps({ getTokenUsage: () => undefined });
    for (const s of createBuiltinSkills(depsNoUsage)) depsNoUsage.registry.register(s);
    const r1 = await depsNoUsage.registry.execute("stats", "", makeCtx());
    expect(r1).not.toContain("API tokens:");

    const depsZeroReason = makeDeps({
      getTokenUsage: () => ({
        inputTokens: 500,
        outputTokens: 100,
        cachedTokens: 0,
        reasoningTokens: 0,
      }),
    });
    for (const s of createBuiltinSkills(depsZeroReason)) depsZeroReason.registry.register(s);
    const r2 = await depsZeroReason.registry.execute("stats", "", makeCtx());
    expect(r2).toContain("Input tokens:     500");
    expect(r2).toContain("Output tokens:    100");
    expect(r2).not.toContain("Reasoning tokens:");
  });

  it("/help deduplicates extraCommands case-insensitively and ignores leading slashes", async () => {
    const deps = makeDeps({
      extraCommands: [
        { name: "/Rewind", description: "Rewind to checkpoint" },
        { name: "rewind", description: "Duplicate rewind" },
        { name: "/HELP", description: "Duplicate builtin" },
      ],
    });
    for (const s of createBuiltinSkills(deps)) deps.registry.register(s);
    const result = await deps.registry.execute("help", "", makeCtx());
    expect(result.match(/\/rewind\b/g)?.length).toBe(1);
    expect(result.match(/\/help\b/g)?.length).toBe(1);
  });

  it("/clear clamps negative removed counts to 0 and /memory show omits leading blank line", async () => {
    const fakeStore = {
      load: () => ({
        instructions: [],
        auto: [{ source: "auto.md", heading: "Tip", content: "remember this", scope: "project" }],
        rules: [],
      }),
    };
    const deps = makeDeps({
      clearMessages: () => -1,
      getMemoryStore: () => fakeStore as any,
    });
    for (const s of createBuiltinSkills(deps)) deps.registry.register(s);

    expect(await deps.registry.execute("clear", "", makeCtx())).toContain("0 messages removed");
    const show = await deps.registry.execute("memory", "show", makeCtx());
    expect(show.startsWith("── Auto Memory ──")).toBe(true);
  });

  it("/cost returns detailed cost breakdown and cache savings when getCostBreakdown is provided", async () => {
    const sampleBreakdown = [
      "╭─ Cost Breakdown ───────────────────────────────╮",
      "│ Total cost:    $0.042000                       │",
      "│ Cache hit:     75.0%                           │",
      "│ Cache savings: $0.054000                       │",
      "╰────────────────────────────────────────────────╯",
    ].join("\n");
    const deps = makeDeps({
      getCostBreakdown: () => sampleBreakdown,
    });
    for (const s of createBuiltinSkills(deps)) deps.registry.register(s);

    const result = await deps.registry.execute("cost", "", makeCtx());
    expect(result).toBe(sampleBreakdown);
    expect(result).toContain("Cache savings:");
  });

  it("/cost reports unavailable when getCostBreakdown is omitted or returns empty string", async () => {
    const depsOmitted = makeDeps();
    for (const s of createBuiltinSkills(depsOmitted)) depsOmitted.registry.register(s);
    expect(await depsOmitted.registry.execute("cost", "", makeCtx())).toBe(
      "Cost breakdown not available.",
    );

    const standalone = createCostSkill(makeDeps({ getCostBreakdown: () => "" }));
    expect(standalone.name).toBe("cost");
    expect(await standalone.handler("", makeCtx())).toBe("Cost breakdown not available.");
  });

  it("/history returns numbered prompt history with default limit 20 and custom [n]", async () => {
    const prompts = Array.from({ length: 25 }, (_, i) => `prompt-${i + 1}`);
    const receivedLimits: Array<number | undefined> = [];
    const deps = makeDeps({
      getPromptHistory: (limit) => {
        receivedLimits.push(limit);
        return limit !== undefined ? prompts.slice(-limit) : prompts;
      },
    });
    for (const s of createBuiltinSkills(deps)) deps.registry.register(s);

    const defResult = await deps.registry.execute("history", "", makeCtx());
    expect(receivedLimits[0]).toBe(20);
    expect(defResult).toContain("Prompt history (20):");
    expect(defResult).toContain(" 1. prompt-6");
    expect(defResult).toContain("20. prompt-25");

    const customResult = await deps.registry.execute("history", "3", makeCtx());
    expect(receivedLimits[1]).toBe(3);
    expect(customResult).toContain("Prompt history (3):");
    expect(customResult).toContain("  1. prompt-23");
    expect(customResult).toContain("  3. prompt-25");
  });

  it("/history handles unavailable, empty, invalid args, and multiline entries cleanly", async () => {
    const depsOmitted = makeDeps();
    for (const s of createBuiltinSkills(depsOmitted)) depsOmitted.registry.register(s);
    expect(await depsOmitted.registry.execute("history", "", makeCtx())).toBe(
      "Prompt history not available.",
    );

    const emptySkill = createHistorySkill(makeDeps({ getPromptHistory: () => [] }));
    expect(emptySkill.name).toBe("history");
    expect(await emptySkill.handler("", makeCtx())).toBe("No prompt history yet.");
    expect(await emptySkill.handler("0", makeCtx())).toContain("Usage: /history [n]");
    expect(await emptySkill.handler("-2", makeCtx())).toContain("Usage: /history [n]");
    expect(await emptySkill.handler("abc", makeCtx())).toContain("Usage: /history [n]");

    const multiSkill = createHistorySkill(
      makeDeps({ getPromptHistory: () => ["line1\nline2", "single", "extra"] }),
    );
    const out = await multiSkill.handler("2", makeCtx());
    expect(out).toContain("Prompt history (2):");
    expect(out).toContain("1. single");
    expect(out).toContain("2. extra");

    const allOut = await multiSkill.handler("5", makeCtx());
    expect(allOut).toContain("1. line1 ↵ line2");
  });
});
