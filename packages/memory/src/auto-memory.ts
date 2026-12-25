// packages/memory/src/auto-memory.ts
import type { AutoMemoryTrigger, AutoMemoryWrite } from "./types.js";

/** Detect auto-memory triggers from conversation context. */
export function detectAutoMemoryTriggers(
  userMessage: string,
  assistantMessage: string,
): AutoMemoryTrigger | null {
  const lower = userMessage.toLowerCase();
  const assistantLower = assistantMessage.toLowerCase();

  // Correction: user explicitly corrects the agent
  const hasCasualWrongQuestion =
    /\b(?:what(?:'s| is) wrong|nothing(?:'s| is)? wrong|if something goes wrong)\b/.test(lower);
  const hasZhDont = lower.includes("不要") && !lower.includes("不要紧");

  if (
    lower.includes("不要这样") ||
    hasZhDont ||
    lower.includes("不对") ||
    lower.includes("错了") ||
    lower.includes("纠正") ||
    /\b(?:that's wrong|you're wrong|wrong approach|correction:|no,\s+actually|don't do that)\b/.test(lower) ||
    (!hasCasualWrongQuestion && /\bwrong\b/.test(lower))
  ) {
    return "correction";
  }

  // Discovery: explicit instruction to remember something
  if (
    lower.includes("记住") ||
    /\b(?:remember (?:this|that|to)|note that|keep in mind)\b/.test(lower)
  ) {
    return "discovery";
  }

  // Preference: explicit user style/tooling preference
  if (
    lower.includes("我喜欢") ||
    lower.includes("我偏好") ||
    lower.includes("从不") ||
    /\b(?:i prefer|i like to|i always prefer|always use|never use)\b/.test(lower)
  ) {
    return "preference";
  }

  // Debug success: assistant resolved a bug/root cause with verification
  if (
    assistantLower &&
    /(?:root cause|fixed the bug|issue was caused by|问题根因|已修复)/.test(assistantLower) &&
    /(?:tests? pass|all passing|verified|测试通过)/.test(assistantLower)
  ) {
    return "debug_success";
  }

  return null;
}

/** Create an auto-memory write from a trigger. */
export function createAutoMemoryWrite(
  trigger: AutoMemoryTrigger,
  content: string,
  context?: string,
): AutoMemoryWrite {
  const trimmedContext = context?.trim();
  return {
    trigger,
    content: content.trim(),
    context: trimmedContext ? trimmedContext : undefined,
  };
}

/**
 * Normalize auto-memory content for deduplication comparisons.
 * Strips optional trailing "Context: ..." metadata, collapses whitespace, and lowercases.
 */
export function normalizeAutoMemoryContent(raw: string): string {
  const withoutContext = raw
    .replace(/\r\n/g, "\n")
    .replace(/\n\nContext:\s*[\s\S]*$/i, "");
  return withoutContext.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Check whether a candidate auto-memory entry duplicates any existing entry body. */
export function isDuplicateAutoMemory(
  existingContents: string[],
  candidateContent: string,
): boolean {
  const target = normalizeAutoMemoryContent(candidateContent);
  if (!target) return true;
  for (const existing of existingContents) {
    if (normalizeAutoMemoryContent(existing) === target) {
      return true;
    }
  }
  return false;
}
