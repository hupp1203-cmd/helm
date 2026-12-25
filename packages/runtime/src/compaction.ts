import type { Message, Provider } from "@helm/core";
import type { TokenCounter } from "./token-counter.js";
import { ContextBuilder } from "./context-builder.js";
import type { Tool } from "@helm/core";

// ── Types ───────────────────────────────────────────────────────────────────

export type CompactionStrategy = "summarize" | "truncate";

export interface CompactionOptions {
  /** Compaction strategy. Default: "summarize". */
  strategy?: CompactionStrategy;
  /**
   * Provider used to generate summaries (required for "summarize" strategy).
   * Can be the same provider as the main agent loop, or a cheaper/faster one.
   */
  provider?: Provider;
  /** Token counter for estimating context size. */
  tokenCounter: TokenCounter;
  /**
   * Number of recent turns to keep uncompressed.
   * The most recent N turns + the initial user message are always preserved.
   * Default: 2.
   */
  keepRecentTurns?: number;
  /** System prompt to always preserve. */
  systemPrompt?: string | null;
  /**
   * When true, prune oversized stale tool outputs outside the most recent
   * `keepRecentTurns` turns before invoking summarize/truncate compaction
   * (zero-LLM fast path). Default: false.
   */
  pruneStaleToolOutputs?: boolean;
  /**
   * Character length threshold above which stale tool outputs are pruned
   * when `pruneStaleToolOutputs` is enabled. Default: 2000.
   */
  pruneThresholdChars?: number;
}

export interface PruneToolOutputsOptions {
  /** Number of most recent turns whose tool outputs are kept intact. Default: 2. */
  keepRecentTurns?: number;
  /** Maximum characters to keep unpruned in older tool messages. Default: 2000. */
  maxToolOutputChars?: number;
}

export interface PruneToolOutputsResult {
  /** New message list with stale oversized tool outputs replaced by concise previews. */
  messages: Message[];
  /** Number of tool messages pruned. */
  prunedCount: number;
  /** Total characters saved across all pruned tool messages. */
  charsSaved: number;
}

export interface CompactionResult {
  /** The compacted message list. */
  messages: Message[];
  /** Whether compaction actually reduced size. */
  didCompact: boolean;
  /** The strategy that actually produced the result (may differ on fallback). */
  strategyUsed?: CompactionStrategy;
  /** Message count before compaction. */
  messageCountBefore: number;
  /** Message count after compaction. */
  messageCountAfter: number;
  /** Estimated tokens before compaction. */
  tokensEstimatedBefore: number;
  /** Estimated tokens after compaction. */
  tokensEstimatedAfter: number;
  /** Human-readable summary (only for "summarize" strategy or pruning). */
  summaryText?: string;
  /** Number of stale tool outputs pruned when pruneStaleToolOutputs fast-path ran. */
  prunedToolOutputs?: number;
  /** Characters saved by stale tool output pruning. */
  pruneCharsSaved?: number;
}

// ── Turn grouping helpers ───────────────────────────────────────────────────

interface Turn {
  messages: Message[];
}

/**
 * Split a flat message list into leading system messages and turns.
 *
 * A turn is: an assistant message + all its tool result messages.
 * The initial user message (first non-system message) is its own "turn".
 * Each subsequent assistant message starts a new turn.
 */
function splitIntoTurns(messages: Message[]): {
  systemMessages: Message[];
  turns: Turn[];
} {
  if (messages.length === 0) return { systemMessages: [], turns: [] };

  const systemMessages: Message[] = [];
  let startIdx = 0;
  while (startIdx < messages.length && messages[startIdx]!.role === "system") {
    systemMessages.push(messages[startIdx]!);
    startIdx++;
  }

  const turns: Turn[] = [];
  let currentTurn: Turn | null = null;

  for (let i = startIdx; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === "assistant") {
      // New assistant message starts a new turn
      currentTurn = { messages: [msg] };
      turns.push(currentTurn);
    } else if (
      msg.role === "tool" &&
      currentTurn &&
      currentTurn.messages[0]?.role === "assistant"
    ) {
      // Tool result belongs to the current assistant turn
      currentTurn.messages.push(msg);
    } else {
      // User message or orphan non-assistant → its own turn
      currentTurn = { messages: [msg] };
      turns.push(currentTurn);
    }
  }

  return { systemMessages, turns };
}

/** Flatten turns back into a message list. */
function turnsToMessages(turns: Turn[]): Message[] {
  return turns.flatMap((t) => t.messages);
}

const DEFAULT_PRUNE_KEEP_RECENT_TURNS = 2;
const DEFAULT_PRUNE_THRESHOLD_CHARS = 2000;

/**
 * Fast, zero-LLM pre-compaction pruning of stale oversized tool outputs.
 *
 * Replaces `tool` messages outside the most recent `keepRecentTurns` turns
 * whose content exceeds `maxToolOutputChars` with a concise head+tail preview
 * while preserving `toolCallId` pairing and leaving recent turns untouched.
 */
export function pruneToolOutputs(
  messages: Message[],
  opts?: PruneToolOutputsOptions,
): PruneToolOutputsResult {
  const keepRecentTurns = opts?.keepRecentTurns ?? DEFAULT_PRUNE_KEEP_RECENT_TURNS;
  const maxToolOutputChars = opts?.maxToolOutputChars ?? DEFAULT_PRUNE_THRESHOLD_CHARS;

  if (!Number.isInteger(keepRecentTurns) || keepRecentTurns < 0) {
    throw new Error("keepRecentTurns must be a non-negative integer");
  }
  if (!Number.isFinite(maxToolOutputChars) || maxToolOutputChars <= 0) {
    throw new Error("maxToolOutputChars must be a positive finite number");
  }

  const { systemMessages, turns } = splitIntoTurns(messages);
  const protectedStart = Math.max(0, turns.length - keepRecentTurns);

  const out: Message[] = [...systemMessages];
  let prunedCount = 0;
  let charsSaved = 0;

  const previewBudget = Math.min(400, Math.max(40, Math.floor(maxToolOutputChars / 4)));
  const headLen = Math.ceil(previewBudget / 2);
  const tailLen = Math.floor(previewBudget / 2);

  for (let t = 0; t < turns.length; t++) {
    const turn = turns[t]!;
    if (t >= protectedStart) {
      out.push(...turn.messages);
      continue;
    }

    for (const msg of turn.messages) {
      if (msg.role === "tool" && msg.content.length > maxToolOutputChars) {
        const head = msg.content.slice(0, headLen).replace(/\s+/g, " ").trim();
        const tail = msg.content.slice(-tailLen).replace(/\s+/g, " ").trim();
        const preview =
          head && tail && msg.content.length > headLen + tailLen
            ? `${head} ... ${tail}`
            : head || tail;
        const prunedContent = `[Pruned tool output: original ${msg.content.length} chars; preview: ${preview}]`;
        if (prunedContent.length < msg.content.length) {
          prunedCount++;
          charsSaved += msg.content.length - prunedContent.length;
          out.push({ ...msg, content: prunedContent });
          continue;
        }
      }
      out.push(msg);
    }
  }

  return { messages: out, prunedCount, charsSaved };
}

/** Build a simple context window for token estimation. */
function estimateTokens(
  messages: Message[],
  tokenCounter: TokenCounter,
  toolDefs: Array<{ name: string; description: string; parameters: Record<string, unknown> }>,
  systemPrompt?: string | null,
): number {
  const cb = new ContextBuilder(tokenCounter);
  const window = cb.build({ systemPrompt, messages, toolDefs });
  return window.estimatedTokens;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  return (
    Boolean(signal?.aborted) ||
    (err instanceof Error && err.name === "AbortError")
  );
}

// ── Summary prompt ──────────────────────────────────────────────────────────

function buildSummaryPrompt(messages: Message[]): string {
  const conversation = messages
    .map((m) => {
      if (m.role === "assistant" && m.toolCalls) {
        const calls = m.toolCalls
          .map((tc) => {
            const rawArgs = JSON.stringify(tc.args);
            const shortArgs =
              rawArgs.length > 500 ? rawArgs.slice(0, 500) + "..." : rawArgs;
            return `  ${tc.name}(${shortArgs})`;
          })
          .join("\n");
        return `assistant:\n${m.content}\n[Tool calls]:\n${calls}`;
      }
      if (m.role === "tool") {
        const short =
          m.content.length > 200
            ? m.content.slice(0, 200) + "..."
            : m.content;
        return `[tool result]: ${short}`;
      }
      return `${m.role}: ${m.content}`;
    })
    .join("\n\n");

  return `Summarize the following conversation into a concise summary that captures the key information, decisions, and results. Keep it brief but complete — future turns will rely on this summary for context.

Conversation:
${conversation}

Summary:`;
}

// ── Compaction ──────────────────────────────────────────────────────────────

export class Compaction {
  /** The configured compaction strategy (read-only after construction). */
  readonly strategy: CompactionStrategy;
  private provider?: Provider;
  private tokenCounter: TokenCounter;
  private keepRecentTurns: number;
  private systemPrompt: string | null;
  private pruneStaleToolOutputs: boolean;
  private pruneThresholdChars: number;

  constructor(options: CompactionOptions) {
    this.strategy = options.strategy ?? "summarize";
    this.provider = options.provider;
    this.tokenCounter = options.tokenCounter;
    const keepRecentTurns = options.keepRecentTurns ?? 2;
    if (!Number.isInteger(keepRecentTurns) || keepRecentTurns < 1) {
      throw new Error("keepRecentTurns must be an integer >= 1");
    }
    this.keepRecentTurns = keepRecentTurns;
    this.systemPrompt = options.systemPrompt ?? null;
    this.pruneStaleToolOutputs = options.pruneStaleToolOutputs === true;
    const pruneThresholdChars = options.pruneThresholdChars ?? DEFAULT_PRUNE_THRESHOLD_CHARS;
    if (!Number.isFinite(pruneThresholdChars) || pruneThresholdChars <= 0) {
      throw new Error("pruneThresholdChars must be a positive finite number");
    }
    this.pruneThresholdChars = pruneThresholdChars;

    if (this.strategy === "summarize" && !this.provider) {
      throw new Error(
        'Compaction strategy "summarize" requires a provider. ' +
          'Pass { provider } in CompactionOptions, or use strategy: "truncate".',
      );
    }
  }

  /**
   * Compact the message list if needed.
   *
   * @param messages - The current message history.
   * @param tools - Currently registered tools (for token estimation).
   * @param signal - Optional AbortSignal for the summary provider call.
   */
  async compact(
    messages: Message[],
    tools: Tool[],
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    if (signal?.aborted) {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    }

    const toolDefs = tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));

    const tokensBefore = estimateTokens(
      messages,
      this.tokenCounter,
      toolDefs,
      this.systemPrompt,
    );

    // Optional zero-LLM fast path: prune oversized stale tool outputs first
    if (this.pruneStaleToolOutputs) {
      const pruned = pruneToolOutputs(messages, {
        keepRecentTurns: this.keepRecentTurns,
        maxToolOutputChars: this.pruneThresholdChars,
      });
      if (pruned.prunedCount > 0) {
        const tokensAfterPrune = estimateTokens(
          pruned.messages,
          this.tokenCounter,
          toolDefs,
          this.systemPrompt,
        );
        if (tokensAfterPrune < tokensBefore) {
          return {
            messages: pruned.messages,
            didCompact: true,
            strategyUsed: "truncate",
            messageCountBefore: messages.length,
            messageCountAfter: pruned.messages.length,
            tokensEstimatedBefore: tokensBefore,
            tokensEstimatedAfter: tokensAfterPrune,
            prunedToolOutputs: pruned.prunedCount,
            pruneCharsSaved: pruned.charsSaved,
            summaryText: `Pruned ${pruned.prunedCount} stale tool output(s) (saved ${pruned.charsSaved} chars)`,
          };
        }
      }
    }

    const { systemMessages, turns } = splitIntoTurns(messages);

    // Need at least: initial user + keepRecentTurns + 1 to compact
    const minTurnsForCompaction = 1 + this.keepRecentTurns + 1;
    if (turns.length < minTurnsForCompaction) {
      return {
        messages,
        didCompact: false,
        messageCountBefore: messages.length,
        messageCountAfter: messages.length,
        tokensEstimatedBefore: tokensBefore,
        tokensEstimatedAfter: tokensBefore,
      };
    }

    // Keep: leading system messages + initial user turn + most recent N turns.
    // Never allow recentTurns to start with an orphan tool message (which APIs
    // reject when not preceded by an assistant message with matching tool_calls).
    const userTurn = turns[0]!;
    let splitIdx = turns.length - this.keepRecentTurns;
    while (splitIdx < turns.length && turns[splitIdx]!.messages[0]?.role === "tool") {
      splitIdx++;
    }
    const recentTurns = turns.slice(splitIdx);
    const middleTurns = turns.slice(1, splitIdx);

    if (middleTurns.length === 0 || recentTurns.length === 0) {
      return {
        messages,
        didCompact: false,
        messageCountBefore: messages.length,
        messageCountAfter: messages.length,
        tokensEstimatedBefore: tokensBefore,
        tokensEstimatedAfter: tokensBefore,
      };
    }

    const middleMessages = turnsToMessages(middleTurns);

    try {
      if (this.strategy === "summarize" && this.provider) {
        return await this.summarizeCompact(
          messages,
          systemMessages,
          middleMessages,
          userTurn,
          recentTurns,
          toolDefs,
          tokensBefore,
          signal,
        );
      }
      return this.truncateCompact(
        messages,
        systemMessages,
        userTurn,
        recentTurns,
        toolDefs,
        tokensBefore,
      );
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw err;
      }
      // Fallback: if summarize fails, fall back to truncate
      if (this.strategy === "summarize") {
        return this.truncateCompact(
          messages,
          systemMessages,
          userTurn,
          recentTurns,
          toolDefs,
          tokensBefore,
        );
      }
      return {
        messages,
        didCompact: false,
        messageCountBefore: messages.length,
        messageCountAfter: messages.length,
        tokensEstimatedBefore: tokensBefore,
        tokensEstimatedAfter: tokensBefore,
      };
    }
  }

  private async summarizeCompact(
    originalMessages: Message[],
    systemMessages: Message[],
    middleMessages: Message[],
    userTurn: Turn,
    recentTurns: Turn[],
    toolDefs: Array<{ name: string; description: string; parameters: Record<string, unknown> }>,
    tokensBefore: number,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    const summaryPrompt = buildSummaryPrompt(middleMessages);

    const provider = this.provider!;
    let summaryText: string;

    // Clear tools before calling summarization so a shared provider doesn't
    // waste tokens on tool schemas or emit tool calls instead of a summary.
    provider.setTools?.([]);
    try {
      const response = await provider.send(
        [{ role: "user", content: summaryPrompt }],
        signal,
      );
      summaryText =
        response.content.trim() || "[Compaction: unable to generate summary]";
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw err;
      }
      // Provider call failed — rethrow so outer catch triggers truncate fallback
      throw err;
    } finally {
      // Restore tools on shared provider so direct callers keep tool definitions intact.
      provider.setTools?.(toolDefs);
    }

    const summaryMessage: Message = {
      role: "user",
      content: `[Previous conversation summary]\n${summaryText}`,
    };

    const compactedMessages = [
      ...systemMessages,
      ...turnsToMessages([userTurn]),
      summaryMessage,
      ...turnsToMessages(recentTurns),
    ];

    const tokensAfter = estimateTokens(
      compactedMessages,
      this.tokenCounter,
      toolDefs,
      this.systemPrompt,
    );

    // Only skip if neither tokens nor message count decreased
    if (
      tokensAfter >= tokensBefore &&
      compactedMessages.length >= originalMessages.length
    ) {
      return {
        messages: originalMessages,
        didCompact: false,
        strategyUsed: "summarize",
        messageCountBefore: originalMessages.length,
        messageCountAfter: originalMessages.length,
        tokensEstimatedBefore: tokensBefore,
        tokensEstimatedAfter: tokensBefore,
      };
    }

    return {
      messages: compactedMessages,
      didCompact: true,
      strategyUsed: "summarize",
      messageCountBefore: originalMessages.length,
      messageCountAfter: compactedMessages.length,
      tokensEstimatedBefore: tokensBefore,
      tokensEstimatedAfter: tokensAfter,
      summaryText,
    };
  }

  private truncateCompact(
    originalMessages: Message[],
    systemMessages: Message[],
    userTurn: Turn,
    recentTurns: Turn[],
    toolDefs: Array<{ name: string; description: string; parameters: Record<string, unknown> }>,
    tokensBefore: number,
  ): CompactionResult {
    const compactedMessages = [
      ...systemMessages,
      ...turnsToMessages([userTurn]),
      {
        role: "user" as const,
        content: `[Earlier conversation truncated — ${this.keepRecentTurns} recent turns kept.]`,
      } as Message,
      ...turnsToMessages(recentTurns),
    ];

    const tokensAfter = estimateTokens(
      compactedMessages,
      this.tokenCounter,
      toolDefs,
      this.systemPrompt,
    );

    if (
      tokensAfter >= tokensBefore &&
      compactedMessages.length >= originalMessages.length
    ) {
      return {
        messages: originalMessages,
        didCompact: false,
        strategyUsed: "truncate",
        messageCountBefore: originalMessages.length,
        messageCountAfter: originalMessages.length,
        tokensEstimatedBefore: tokensBefore,
        tokensEstimatedAfter: tokensBefore,
      };
    }

    return {
      messages: compactedMessages,
      didCompact: true,
      strategyUsed: "truncate",
      messageCountBefore: originalMessages.length,
      messageCountAfter: compactedMessages.length,
      tokensEstimatedBefore: tokensBefore,
      tokensEstimatedAfter: tokensAfter,
    };
  }
}
