import { describe, it, expect } from "vitest";
import {
  detectAutoMemoryTriggers,
  createAutoMemoryWrite,
  normalizeAutoMemoryContent,
  isDuplicateAutoMemory,
} from "./auto-memory.js";

describe("detectAutoMemoryTriggers", () => {
  it("detects correction trigger", () => {
    expect(detectAutoMemoryTriggers("不要这样写", "")).toBe("correction");
    expect(detectAutoMemoryTriggers("不对，应该是...", "")).toBe("correction");
    expect(detectAutoMemoryTriggers("That's wrong", "")).toBe("correction");
  });

  it("detects discovery trigger", () => {
    expect(detectAutoMemoryTriggers("记住这个命令", "")).toBe("discovery");
    expect(detectAutoMemoryTriggers("Remember this pattern", "")).toBe("discovery");
  });

  it("detects preference trigger", () => {
    expect(detectAutoMemoryTriggers("我喜欢用中文回复", "")).toBe("preference");
    expect(detectAutoMemoryTriggers("I prefer dark mode", "")).toBe("preference");
  });

  it("returns null for neutral messages and casual wrong questions", () => {
    expect(detectAutoMemoryTriggers("hello", "")).toBeNull();
    expect(detectAutoMemoryTriggers("what is the weather?", "")).toBeNull();
    expect(detectAutoMemoryTriggers("what is wrong with this test?", "")).toBeNull();
    expect(detectAutoMemoryTriggers("what's wrong here?", "")).toBeNull();
    expect(detectAutoMemoryTriggers("不要紧，继续吧", "")).toBeNull();
  });
});

describe("createAutoMemoryWrite", () => {
  it("creates a trimmed write object", () => {
    const write = createAutoMemoryWrite("discovery", "  vitest needs typecheck  ", "  during testing ");
    expect(write.trigger).toBe("discovery");
    expect(write.content).toBe("vitest needs typecheck");
    expect(write.context).toBe("during testing");
  });

  it("works without context and drops blank context", () => {
    const write = createAutoMemoryWrite("correction", "use interface not type");
    expect(write.context).toBeUndefined();
    const blankCtx = createAutoMemoryWrite("correction", "use interface", "   ");
    expect(blankCtx.context).toBeUndefined();
  });

  it("detects debug_success from assistantMessage and avoids casual false positives", () => {
    expect(
      detectAutoMemoryTriggers("why did it fail?", "The root cause was a null check. Fixed the bug and all tests pass."),
    ).toBe("debug_success");
    expect(detectAutoMemoryTriggers("I don't know if this works", "")).toBeNull();
    expect(detectAutoMemoryTriggers("It is actually nice today", "")).toBeNull();
  });
});

describe("auto-memory deduplication", () => {
  it("normalizes case, whitespace, and trailing Context lines", () => {
    expect(
      normalizeAutoMemoryContent("  Use   pnpm test\n\nContext: CI failed  "),
    ).toBe("use pnpm test");
  });

  it("detects duplicate entries regardless of whitespace, casing, or context", () => {
    const existing = ["Vitest needs typecheck first.\n\nContext: initial run"];
    expect(isDuplicateAutoMemory(existing, "  vitest   needs typecheck first. ")).toBe(true);
    expect(isDuplicateAutoMemory(existing, "Different discovery")).toBe(false);
    expect(isDuplicateAutoMemory(existing, "   ")).toBe(true);
  });
});
