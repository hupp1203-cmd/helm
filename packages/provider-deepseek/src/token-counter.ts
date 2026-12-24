import type { Message, ToolDef } from "@helm/core";
import type { TokenCounter } from "@helm/runtime";
// gpt-tokenizer is ESM-only; default export uses o200k_base encoding.
import { encode } from "gpt-tokenizer";

// ── OpenAITokenCounter ────────────────────────────────────────────────────
//
// Uses gpt-tokenizer's default encoding (o200k_base) as a pure-JS
// approximation for budget estimation and context window management.

export class OpenAITokenCounter implements TokenCounter {
  countText(text: string): number {
    if (!text) return 0;
    try {
      return encode(text).length;
    } catch {
      // Fallback to character heuristic if encoding fails
      return Math.max(1, Math.ceil(text.length / 4));
    }
  }

  countMessages(messages: Message[]): number {
    if (messages.length === 0) return 0;
    let total = 0;
    for (const msg of messages) {
      // Role overhead (~3 tokens per message for formatting)
      total += 3;
      total += this.countText(msg.role);
      total += this.countText(msg.content);
      if (msg.role === "assistant" && msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          total += this.countText(tc.name);
          total += this.countText(JSON.stringify(tc.args));
        }
      }
    }
    // Every reply is primed with <|start|>assistant<|message|> (~3 tokens)
    total += 3;
    return total;
  }

  countToolDefs(toolDefs: ToolDef[]): number {
    let total = 0;
    for (const td of toolDefs) {
      total += this.countText(td.name);
      total += this.countText(td.description);
      total += this.countText(JSON.stringify(td.parameters));
      // Tool definition overhead (~6 tokens per tool)
      total += 6;
    }
    return total;
  }
}
