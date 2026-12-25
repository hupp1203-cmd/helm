import { describe, it, expect } from "vitest";
import { Compaction, type CompactionOptions } from "./compaction.js";
import { CharTokenCounter } from "./token-counter.js";
import type { Message, Tool, ToolCall } from "@helm/core";
import { ScriptedProvider } from "./scripted-provider.js";

// ── Helpers ────────────────────────────────────────────────────────────────

function makeTools(): Tool[] {
  return [
    {
      name: "echo",
      description: "echoes input",
      parameters: {},
      execute: async () => "ok",
    },
    {
      name: "read",
      description: "reads files",
      parameters: {},
      execute: async () => "content",
    },
  ];
}

function userMsg(content: string): Message {
  return { role: "user", content };
}

function asstMsg(content: string, toolCalls?: ToolCall[]): Message {
  return { role: "assistant", content, toolCalls } as Message;
}

function toolMsg(toolCallId: string, content: string): Message {
  return { role: "tool", content, toolCallId } as Message;
}

/** Build a multi-turn conversation with tool calls. */
function buildLongConversation(turnCount: number): Message[] {
  const messages: Message[] = [userMsg("Initial user request")];
  for (let i = 0; i < turnCount; i++) {
    messages.push(
      asstMsg(`Turn ${i} assistant`, [
        { id: `tc${i}`, name: "echo", args: { text: `hello${i}` } },
      ]),
    );
    messages.push(toolMsg(`tc${i}`, `echo: hello${i}`));
  }
  return messages;
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("Compaction.truncate", () => {
  const options: CompactionOptions = {
    strategy: "truncate",
    tokenCounter: new CharTokenCounter(),
    keepRecentTurns: 2,
  };

  it("does not compact when there are too few turns", async () => {
    const comp = new Compaction(options);
    // 1 user + 2 assistant+tool turns = 5 messages, but only 3 turns
    // Need: 1 (user) + 2 (keepRecent) + 1 (to compact) = 4 turns minimum
    const messages = buildLongConversation(2); // 3 turns total
    const result = await comp.compact(messages, makeTools());
    expect(result.didCompact).toBe(false);
    expect(result.messages).toEqual(messages);
  });

  it("compacts when there are enough turns", async () => {
    const comp = new Compaction(options);
    // 1 user + 5 assistant+tool turns = 11 messages, 6 turns
    const messages = buildLongConversation(5);
    expect(messages.length).toBe(11); // 1 user + 5*2 (asst+tool)
    const result = await comp.compact(messages, makeTools());
    expect(result.didCompact).toBe(true);
    expect(result.messageCountBefore).toBe(11);
    // After: user (1) + truncation note (1) + 2 turns * 2 = 6
    expect(result.messageCountAfter).toBeLessThan(11);
    expect(result.tokensEstimatedAfter).toBeGreaterThan(0);
  });

  it("keeps the initial user message", async () => {
    const comp = new Compaction(options);
    const messages = buildLongConversation(5);
    const result = await comp.compact(messages, makeTools());
    expect(result.didCompact).toBe(true);
    const first = result.messages[0];
    expect(first.role).toBe("user");
    expect(first.content).toBe("Initial user request");
  });

  it("keeps the most recent turns uncompressed", async () => {
    const comp = new Compaction(options);
    const messages = buildLongConversation(5);
    const result = await comp.compact(messages, makeTools());
    expect(result.didCompact).toBe(true);
    // Should end with the last 2 turns
    const lastMessages = result.messages.slice(-4); // 2 turns * 2 msgs each
    expect(lastMessages[0].role).toBe("assistant");
    expect(lastMessages[1].role).toBe("tool");
    expect(lastMessages[2].role).toBe("assistant");
    expect(lastMessages[3].role).toBe("tool");
  });

  it("inserts truncation note message", async () => {
    const comp = new Compaction(options);
    const messages = buildLongConversation(5);
    const result = await comp.compact(messages, makeTools());
    expect(result.didCompact).toBe(true);
    // After user message, there should be a truncation note
    expect(result.messages[1].role).toBe("user");
    expect(result.messages[1].content).toContain("truncated");
  });

  it("preserves tool call/result pair integrity", async () => {
    const comp = new Compaction(options);
    // 1 user + 4 turns = 9 messages
    const messages = buildLongConversation(4);
    const result = await comp.compact(messages, makeTools());
    expect(result.didCompact).toBe(true);
    // After compaction, the last message should be from turn 3 (the last turn)
    const last = result.messages[result.messages.length - 1];
    expect(last.role).toBe("tool");
    expect(last.content).toContain("echo: hello3");
    // The penultimate should be the assistant message for turn 3
    const penultimate = result.messages[result.messages.length - 2];
    expect(penultimate.role).toBe("assistant");
    expect(penultimate.content).toContain("Turn 3");
  });
});

describe("Compaction.summarize", () => {
  const summaryResponse = "This conversation involved echo operations testing turn logic.";

  function makeSummarizeOpts(providerResponses?: string[]): CompactionOptions {
    const responses = providerResponses ?? [summaryResponse];
    return {
      strategy: "summarize",
      provider: new ScriptedProvider(
        responses.map((r) => ({ role: "assistant", content: r })),
      ),
      tokenCounter: new CharTokenCounter(),
      keepRecentTurns: 2,
    };
  }

  it("summarizes middle turns via provider", async () => {
    const messages = buildLongConversation(5);
    const comp = new Compaction(makeSummarizeOpts());
    const result = await comp.compact(messages, makeTools());

    expect(result.didCompact).toBe(true);
    expect(result.summaryText).toBeDefined();
    expect(result.summaryText).toContain("conversation involved");
    expect(result.messageCountAfter).toBeLessThan(result.messageCountBefore);
  });

  it("includes summary as a user message", async () => {
    const messages = buildLongConversation(5);
    const comp = new Compaction(makeSummarizeOpts());
    const result = await comp.compact(messages, makeTools());

    // The summary should be a user message after the initial user message
    const summaryMsg = result.messages[1];
    expect(summaryMsg.role).toBe("user");
    expect(summaryMsg.content).toContain("[Previous conversation summary]");
    expect(summaryMsg.content).toContain(summaryResponse);
  });

  it("falls back to truncation when provider fails", async () => {
    const messages = buildLongConversation(5);
    // Provider with error responses by using a provider that throws
    const brokenProvider = {
      send: async () => {
        throw new Error("provider failure");
      },
      setTools: () => {},
    };
    const comp = new Compaction({
      strategy: "summarize",
      provider: brokenProvider as CompactionOptions["provider"],
      tokenCounter: new CharTokenCounter(),
      keepRecentTurns: 2,
    });
    const result = await comp.compact(messages, makeTools());

    // Should still compact (truncation fallback)
    expect(result.didCompact).toBe(true);
    // No summary text from provider (fallback generates a placeholder)
    if (result.summaryText) {
      expect(result.summaryText).toContain("Compacted");
    }
  });

  it("does not compact when compaction would not reduce size", async () => {
    // Only 2 assistant+tool turns = too few to compress
    const messages = buildLongConversation(2);
    const comp = new Compaction(makeSummarizeOpts());
    const result = await comp.compact(messages, makeTools());
    expect(result.didCompact).toBe(false);
  });

  it("requires provider for summarize strategy", () => {
    expect(() => {
      new Compaction({
        strategy: "summarize",
        tokenCounter: new CharTokenCounter(),
      });
    }).toThrow("requires a provider");
  });
});

describe("Compaction with system prompt", () => {
  it("does not include system prompt in compacted messages", async () => {
    const options: CompactionOptions = {
      strategy: "truncate",
      tokenCounter: new CharTokenCounter(),
      systemPrompt: "You are a helpful assistant.",
      keepRecentTurns: 1,
    };
    const comp = new Compaction(options);
    const messages = buildLongConversation(4);
    const result = await comp.compact(messages, makeTools());

    // System prompt should NOT appear as a message
    for (const msg of result.messages) {
      expect(msg.content).not.toBe("You are a helpful assistant.");
    }
  });

  it("never leaves an orphan tool message at the start of kept recentTurns", async () => {
    const comp = new Compaction({
      strategy: "truncate",
      tokenCounter: new CharTokenCounter(),
      keepRecentTurns: 2,
    });
    const messages: Message[] = [
      userMsg("Initial prompt"),
      asstMsg("Turn 1", [{ id: "tc1", name: "echo", args: { text: "a" } }]),
      toolMsg("tc1", "echo: a"),
      userMsg("Follow up"),
      toolMsg("orphan-tc", "orphan tool output"),
      asstMsg("Final turn", [{ id: "tc2", name: "echo", args: { text: "b" } }]),
      toolMsg("tc2", "echo: b"),
    ];
    const result = await comp.compact(messages, makeTools());
    expect(result.didCompact).toBe(true);
    // The message immediately after the truncation summary must NOT be an orphan tool message
    expect(result.messages[2]?.role).toBe("assistant");
    expect(result.messages[3]?.role).toBe("tool");
  });

  it("restores provider tools in finally and handles whitespace-only summaries", async () => {
    const toolSnapshots: number[] = [];
    const sharedProvider = {
      setTools(defs: Array<{ name: string; description: string; parameters: Record<string, unknown> }>) {
        toolSnapshots.push(defs.length);
      },
      async send(msgs: Message[]): Promise<Message> {
        // Verify oversized tool call args were capped in the summary prompt
        expect(msgs[0]!.content.length).toBeLessThan(2000);
        return { role: "assistant", content: "   \n  " };
      },
    };

    const comp = new Compaction({
      strategy: "summarize",
      provider: sharedProvider,
      tokenCounter: new CharTokenCounter(),
      keepRecentTurns: 1,
    });
    const messages: Message[] = [
      userMsg("Start"),
      asstMsg("Huge write", [{ id: "tc1", name: "write", args: { content: "z".repeat(4000) } }]),
      toolMsg("tc1", "ok"),
      asstMsg("Turn 2", [{ id: "tc2", name: "echo", args: { text: "b" } }]),
      toolMsg("tc2", "echo: b"),
      asstMsg("Turn 3", [{ id: "tc3", name: "echo", args: { text: "c" } }]),
      toolMsg("tc3", "echo: c"),
    ];

    const result = await comp.compact(messages, makeTools());
    expect(result.didCompact).toBe(true);
    expect(result.summaryText).toBe("[Compaction: unable to generate summary]");
    // Cleared to 0 before send(), restored to 2 in finally
    expect(toolSnapshots).toEqual([0, 2]);
  });
});

describe("pruneToolOutputs and pre-compaction pruning", () => {
  it("prunes oversized tool outputs outside keepRecentTurns while preserving toolCallId pairing and immutability", async () => {
    const { pruneToolOutputs } = await import("./compaction.js");
    const bigOld = "HEAD_START_" + "x".repeat(3000) + "_TAIL_END";
    const bigRecent = "RECENT_START_" + "y".repeat(3000) + "_RECENT_END";

    const messages: Message[] = [
      userMsg("Investigate logs"),
      asstMsg("Turn 1", [{ id: "tc-old", name: "read", args: { filePath: "old.log" } }]),
      toolMsg("tc-old", bigOld),
      asstMsg("Turn 2", [{ id: "tc-small", name: "echo", args: {} }]),
      toolMsg("tc-small", "small ok"),
      asstMsg("Turn 3", [{ id: "tc-rec1", name: "read", args: { filePath: "new.log" } }]),
      toolMsg("tc-rec1", bigRecent),
      asstMsg("Turn 4", [{ id: "tc-rec2", name: "echo", args: {} }]),
      toolMsg("tc-rec2", "latest"),
    ];

    const res = pruneToolOutputs(messages, {
      keepRecentTurns: 2,
      maxToolOutputChars: 1000,
    });

    expect(res.prunedCount).toBe(1);
    expect(res.charsSaved).toBeGreaterThan(2500);
    expect(res.messages).toHaveLength(messages.length);

    // Original input array and message objects are untouched
    expect(messages[2]!.content).toBe(bigOld);

    // Pruned tool message retains role, toolCallId, and concise head+tail preview
    const prunedMsg = res.messages[2]!;
    expect(prunedMsg.role).toBe("tool");
    if (prunedMsg.role === "tool") {
      expect(prunedMsg.toolCallId).toBe("tc-old");
      expect(prunedMsg.content).toMatch(/^\[Pruned tool output: original \d+ chars; preview: /);
      expect(prunedMsg.content).toContain("HEAD_START_");
      expect(prunedMsg.content).toContain("...");
      expect(prunedMsg.content).toContain("_TAIL_END");
      expect(prunedMsg.content.length).toBeLessThan(500);
    }

    // Small old tool output and recent oversized tool output remain completely intact
    expect(res.messages[4]!.content).toBe("small ok");
    expect(res.messages[6]!.content).toBe(bigRecent);
    expect(res.messages[8]!.content).toBe("latest");
  });

  it("Compaction uses zero-LLM pruning fast path when pruneStaleToolOutputs is true and falls through otherwise", async () => {
    let providerCalls = 0;
    const provider = {
      async send(): Promise<Message> {
        providerCalls++;
        return { role: "assistant", content: "LLM summary text." };
      },
    };

    const comp = new Compaction({
      strategy: "summarize",
      provider,
      tokenCounter: new CharTokenCounter(),
      keepRecentTurns: 2,
      pruneStaleToolOutputs: true,
      pruneThresholdChars: 500,
    });

    // Conversation with a huge stale tool output -> pruned without invoking provider!
    const withHugeTool: Message[] = [
      userMsg("Start"),
      asstMsg("Turn 1", [{ id: "tc1", name: "read", args: {} }]),
      toolMsg("tc1", "BEGIN_" + "A".repeat(4000) + "_FINISH"),
      asstMsg("Turn 2", [{ id: "tc2", name: "echo", args: {} }]),
      toolMsg("tc2", "ok2"),
      asstMsg("Turn 3", [{ id: "tc3", name: "echo", args: {} }]),
      toolMsg("tc3", "ok3"),
    ];

    const fastRes = await comp.compact(withHugeTool, makeTools());
    expect(fastRes.didCompact).toBe(true);
    expect(providerCalls).toBe(0);
    expect(fastRes.prunedToolOutputs).toBe(1);
    expect(fastRes.pruneCharsSaved).toBeGreaterThan(3000);
    expect(fastRes.tokensEstimatedAfter).toBeLessThan(fastRes.tokensEstimatedBefore);
    expect(fastRes.messages).toHaveLength(withHugeTool.length);
    expect(fastRes.messages[2]!.content).toContain("[Pruned tool output:");

    // Second compaction on the already-pruned messages (no oversized outputs left) falls through to summarize!
    const secondRes = await comp.compact(fastRes.messages, makeTools());
    expect(secondRes.didCompact).toBe(true);
    expect(providerCalls).toBe(1);
    expect(secondRes.strategyUsed).toBe("summarize");
    expect(secondRes.summaryText).toBe("LLM summary text.");
  });
});
