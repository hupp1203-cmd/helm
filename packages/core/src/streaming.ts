// packages/core/src/streaming.ts

/**
 * Streaming events emitted by providers during SSE consumption.
 *
 * These are distinct from RunEvent — RunEvent records turn-level facts
 * for the journal; StreamingEvent captures sub-token deltas for real-time
 * consumer display (REPL, future TUI, etc.).
 */
export type StreamingEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_call_delta"; id: string; name: string; argumentsDelta: string }
  | {
      type: "tool_output_delta";
      toolCallId: string;
      toolName: string;
      stream: "stdout" | "stderr";
      text: string;
    }
  | { type: "thinking_delta"; text: string }
  | { type: "turn_start"; turnIndex: number }
  | { type: "turn_end"; turnIndex: number };

/**
 * Aggregate statistics collected from streaming events.
 */
export interface StreamingStats {
  /** Total text characters received. */
  textChars: number;
  /** Total text tokens received (character count as proxy; kept in sync with textChars for backward compatibility). */
  textTokens: number;
  /** Number of tool call deltas received. */
  toolCallDeltas: number;
  /** Total thinking characters received. */
  thinkingChars: number;
  /** Total thinking tokens received (character count as proxy; kept in sync with thinkingChars for backward compatibility). */
  thinkingTokens: number;
  /** Number of text_delta events received. */
  textDeltaCount: number;
  /** Number of tool_call_delta events received. */
  toolCallDeltaCount: number;
  /** Number of thinking_delta events received. */
  thinkingDeltaCount: number;
  /** Total tool output characters received via tool_output_delta. */
  toolOutputChars: number;
  /** Number of tool_output_delta events received. */
  toolOutputDeltaCount: number;
}

export type StreamingEventHandler = (event: StreamingEvent) => void;

/**
 * Synchronous event bus for streaming events.
 *
 * Providers emit events during SSE consumption; consumers (REPL, journal,
 * eval harness) subscribe. Emit is synchronous — handlers run inline so
 * the REPL can print tokens without buffering.
 *
 * Multiple subscribers are supported. unsubscribe() removes a handler.
 */
export class StreamingBus {
  private handlers: Set<StreamingEventHandler> = new Set();
  private _stats: StreamingStats = {
    textChars: 0,
    textTokens: 0,
    toolCallDeltas: 0,
    thinkingChars: 0,
    thinkingTokens: 0,
    textDeltaCount: 0,
    toolCallDeltaCount: 0,
    thinkingDeltaCount: 0,
    toolOutputChars: 0,
    toolOutputDeltaCount: 0,
  };

  /** Subscribe to streaming events. Returns an unsubscribe function. */
  on(handler: StreamingEventHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  /** Unsubscribe a previously registered handler. */
  off(handler: StreamingEventHandler): void {
    this.handlers.delete(handler);
  }

  /** Remove all active subscribers. */
  clear(): void {
    this.handlers.clear();
  }

  /** Emit a streaming event to all subscribers. Synchronous. */
  emit(event: StreamingEvent): void {
    this.updateStats(event);
    for (const handler of [...this.handlers]) {
      try {
        handler(event);
      } catch {
        // Isolate subscriber errors so remaining listeners and providers continue
      }
    }
  }

  /** Current aggregate statistics (shallow copy). */
  get stats(): Readonly<StreamingStats> {
    return { ...this._stats };
  }

  /** Reset all statistics to zero. */
  resetStats(): void {
    this._stats = {
      textChars: 0,
      textTokens: 0,
      toolCallDeltas: 0,
      thinkingChars: 0,
      thinkingTokens: 0,
      textDeltaCount: 0,
      toolCallDeltaCount: 0,
      thinkingDeltaCount: 0,
      toolOutputChars: 0,
      toolOutputDeltaCount: 0,
    };
  }

  /** Number of active subscribers. */
  get listenerCount(): number {
    return this.handlers.size;
  }

  private updateStats(event: StreamingEvent): void {
    switch (event.type) {
      case "text_delta":
        this._stats.textChars += event.text.length;
        this._stats.textTokens += event.text.length;
        this._stats.textDeltaCount++;
        break;
      case "tool_call_delta":
        this._stats.toolCallDeltas++;
        this._stats.toolCallDeltaCount++;
        break;
      case "tool_output_delta":
        this._stats.toolOutputChars += event.text.length;
        this._stats.toolOutputDeltaCount++;
        break;
      case "thinking_delta":
        this._stats.thinkingChars += event.text.length;
        this._stats.thinkingTokens += event.text.length;
        this._stats.thinkingDeltaCount++;
        break;
      // turn_start / turn_end — no stats to update
    }
  }
}
