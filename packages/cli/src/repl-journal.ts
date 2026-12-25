import type { JsonlJournal, StreamingBus } from "@helm/core";
import { theme } from "./theme.js";
import { sanitize, isBinary, collapseOutput } from "./sanitize.js";
import {
  renderToolCard,
  renderErrorCard,
  renderSystemNotice,
  formatToolSummary,
} from "./transcript.js";
import { SPIN_VERBS, type StatusController } from "./repl-ui.js";

export interface StreamAndJournalController {
  resetForNewTurn(): void;
  flushLineBreak(): void;
  getStreamedTextThisTurn(): boolean;
  clearPendingNonStreamedText(): void;
  clearPendingCalls(): void;
  dispose(): void;
}

export function createStreamAndJournalController(opts: {
  journal: JsonlJournal;
  streamingBus?: StreamingBus;
  status: StatusController;
  getTurnCount: () => number;
  getShowThinking: () => boolean;
  isTurnAborted: () => boolean;
  isJournalClosed: () => boolean;
  isTTY?: boolean;
  enableToolStream?: boolean;
}): StreamAndJournalController {
  const {
    journal,
    streamingBus,
    status,
    getTurnCount,
    getShowThinking,
    isTurnAborted,
    isJournalClosed,
    isTTY = false,
    enableToolStream = true,
  } = opts;

  let streamedTextThisTurn = false;
  let streamedTextEndedWithNewline = true;
  let streamingThinkingActive = false;
  let thinkingCharsThisInnerTurn = 0;
  let lastInnerTurnRestarted = 0;
  // Hold non-streamed assistant:text until a tool:call proves it is intermediate narration,
  // avoiding double-printing the final assistant reply (which renderAssistantCard renders once).
  let pendingNonStreamedText: string | null = null;
  let callSeq = 0;
  const toolLineBuffers = new Map<string, string>();
  const pendingCalls = new Map<
    string,
    { name: string; args: Record<string, unknown>; startMs: number }
  >();

  const emitToolStreamLine = (stream: "stdout" | "stderr", rawLine: string): void => {
    const cleaned = sanitize(rawLine).replace(/\r/g, "").trimEnd();
    if (!cleaned) return;
    const clipped = cleaned.length > 160 ? cleaned.slice(0, 159) + "…" : cleaned;
    const prefix = stream === "stderr" ? theme.warning("  │ ") : theme.dim("  │ ");
    status.emit(prefix + (stream === "stderr" ? theme.warning(clipped) : theme.dim(clipped)));
  };

  const flushToolStreamBuffer = (toolCallId?: string): void => {
    if (toolCallId) {
      for (const stream of ["stdout", "stderr"] as const) {
        const key = `${toolCallId}:${stream}`;
        const rem = toolLineBuffers.get(key);
        if (rem) {
          emitToolStreamLine(stream, rem);
          toolLineBuffers.delete(key);
        }
      }
      return;
    }
    for (const [key, rem] of toolLineBuffers) {
      if (rem) {
        const stream = key.endsWith(":stderr") ? "stderr" : "stdout";
        emitToolStreamLine(stream, rem);
      }
    }
    toolLineBuffers.clear();
  };

  const resetInnerTurnStreamState = (): void => {
    streamedTextThisTurn = false;
    streamedTextEndedWithNewline = true;
    streamingThinkingActive = false;
    thinkingCharsThisInnerTurn = 0;
    pendingNonStreamedText = null;
    toolLineBuffers.clear();
    status.state.thinkingChars = 0;
  };

  const flushLineBreak = (): void => {
    if (streamingThinkingActive) {
      process.stdout.write("\n");
      streamingThinkingActive = false;
    } else if (streamedTextThisTurn && !streamedTextEndedWithNewline) {
      process.stdout.write("\n");
      streamedTextEndedWithNewline = true;
    }
  };

  const handleInnerTurnStart = (innerIdx: number): void => {
    if (innerIdx <= 0 || innerIdx <= lastInnerTurnRestarted) return;
    lastInnerTurnRestarted = innerIdx;
    flushLineBreak();
    resetInnerTurnStreamState();
    const spinner = status.getSpinner();
    if (spinner) {
      const nextVerb = SPIN_VERBS[(getTurnCount() + innerIdx) % SPIN_VERBS.length]!;
      spinner.restart(nextVerb);
    }
  };

  const unsubscribeStreaming = streamingBus?.on((event) => {
    if (isTurnAborted()) return;
    if (event.type === "turn_start") {
      if (event.turnIndex > 0) {
        handleInnerTurnStart(event.turnIndex);
      } else {
        flushLineBreak();
        resetInnerTurnStreamState();
      }
    } else if (event.type === "thinking_delta") {
      thinkingCharsThisInnerTurn += event.text.length;
      status.state.thinkingChars = thinkingCharsThisInnerTurn;
      if (getShowThinking()) {
        status.getSpinner()?.stop();
        if (!streamingThinkingActive) {
          if (streamedTextThisTurn && !streamedTextEndedWithNewline) {
            process.stdout.write("\n");
            streamedTextEndedWithNewline = true;
          }
          process.stdout.write(theme.dim("💭 "));
          streamingThinkingActive = true;
        }
        process.stdout.write(theme.dim(event.text));
      } else {
        const spinner = status.getSpinner();
        spinner?.setDetail(`${thinkingCharsThisInnerTurn} chars`);
        spinner?.setLabel("Thinking…");
      }
    } else if (event.type === "text_delta") {
      status.getSpinner()?.stop();
      if (streamingThinkingActive) {
        process.stdout.write("\n" + theme.dim("──") + "\n");
        streamingThinkingActive = false;
      }
      streamedTextThisTurn = true;
      pendingNonStreamedText = null;
      streamedTextEndedWithNewline = event.text.endsWith("\n");
      process.stdout.write(event.text);
    } else if (event.type === "tool_output_delta") {
      if (!isTTY || !enableToolStream) return;
      const key = `${event.toolCallId}:${event.stream}`;
      const combined = (toolLineBuffers.get(key) ?? "") + event.text;
      const lines = combined.split("\n");
      const tail = lines.pop() ?? "";
      if (tail) {
        toolLineBuffers.set(key, tail);
      } else {
        toolLineBuffers.delete(key);
      }
      for (const line of lines) {
        emitToolStreamLine(event.stream, line);
      }
    }
  });

  const originalAppend = journal.append.bind(journal);
  journal.append = async function (event) {
    const e = event as Record<string, unknown>;
    switch (e.type) {
      case "turn:start": {
        const innerIdx = typeof e.turnIndex === "number" ? e.turnIndex : 0;
        handleInnerTurnStart(innerIdx);
        break;
      }
      case "assistant:text": {
        if (streamedTextThisTurn) break;
        flushLineBreak();
        const text = String(e.content ?? "").trim();
        if (text) {
          pendingNonStreamedText = text;
        }
        break;
      }
      case "tool:call": {
        flushLineBreak();
        if (pendingNonStreamedText) {
          status.emit(theme.bold("● ") + pendingNonStreamedText);
          pendingNonStreamedText = null;
        }
        const toolName = String(e.toolName ?? "");
        const args = (e.args as Record<string, unknown>) ?? {};
        const rawId = typeof e.toolCallId === "string" && e.toolCallId ? e.toolCallId : "";
        const callKey = rawId || `${String(e.runId ?? "")}_${toolName}_${++callSeq}`;
        pendingCalls.set(callKey, { name: toolName, args, startMs: Date.now() });
        status.state.currentTool = toolName;
        status.paintStatusBar();
        break;
      }
      case "tool:result": {
        const toolName = String(e.toolName ?? "");
        const rawId = typeof e.toolCallId === "string" && e.toolCallId ? e.toolCallId : "";
        if (isTTY && enableToolStream) {
          flushToolStreamBuffer(rawId || undefined);
        }
        let matchedKey = rawId && pendingCalls.has(rawId) ? rawId : "";
        if (!matchedKey) {
          const fallbackPrefix = `${String(e.runId ?? "")}_${toolName}`;
          for (const [k, v] of pendingCalls) {
            if (k === fallbackPrefix || k.startsWith(`${fallbackPrefix}_`) || v.name === toolName) {
              matchedKey = k;
              break;
            }
          }
        }
        const pending = matchedKey ? pendingCalls.get(matchedKey) : undefined;
        if (matchedKey) pendingCalls.delete(matchedKey);

        const raw = String(e.output ?? "");
        const success = !raw.startsWith("Error:");
        const collapseRes = isBinary(Buffer.from(raw))
          ? { text: "[Binary output]", collapsed: false }
          : collapseOutput(raw);
        const cleaned = sanitize(collapseRes.text);
        const summary = formatToolSummary(toolName, cleaned);
        const durationMs = pending ? Date.now() - pending.startMs : 0;

        status.emit(
          renderToolCard(
            {
              name: toolName,
              args: pending?.args,
              success,
              durationMs,
              summary: summary || undefined,
            },
            theme,
          ),
        );
        if (collapseRes.collapsed) {
          status.emit(theme.dim("  (output collapsed — run /expand to view full output)"));
        }
        if (pendingCalls.size === 0) {
          status.state.currentTool = null;
        } else {
          const nextPending = pendingCalls.values().next().value;
          status.state.currentTool = nextPending?.name ?? null;
        }
        status.paintStatusBar();
        break;
      }
      case "compaction":
        status.emit(
          renderSystemNotice(
            `Compaction: msgs ${e.messageCountBefore}→${e.messageCountAfter}`,
            theme,
          ),
        );
        break;
      case "error":
        status.emit(renderErrorCard(String(e.message), theme));
        break;
      case "run:cancelled":
        status.emit(theme.dim(`⏹ Cancelled: ${e.reason}`));
        break;
      case "plugin:load":
        status.emit(
          renderSystemNotice(
            `Plugin "${e.pluginName}" v${e.pluginVersion} loaded (${e.toolCount} tools)`,
            theme,
          ),
        );
        break;
      case "plugin:error":
        status.emit(renderSystemNotice(`Plugin "${e.pluginName}" error: ${e.message}`, theme));
        break;
      case "skill:call":
        break;
      case "skill:error":
        status.emit(renderSystemNotice(`Skill "/${e.skillName}" error: ${e.message}`, theme));
        break;
      case "memory:load":
        break;
      case "memory:write":
        status.emit(
          renderSystemNotice(
            `Memory written (${e.memoryType}${e.trigger ? `, trigger=${e.trigger}` : ""})`,
            theme,
          ),
        );
        break;
      case "memory:clear":
        status.emit(renderSystemNotice(`Memory cleared (scope=${e.scope})`, theme));
        break;
      case "checkpoint:create":
        status.emit(renderSystemNotice(`Checkpoint ${e.checkpointId} (${e.checkpointType})`, theme));
        break;
      case "checkpoint:restore":
        status.emit(renderSystemNotice(`Restored to ${e.checkpointId} (${e.action})`, theme));
        break;
      case "checkpoint:summarize":
        status.emit(
          renderSystemNotice(
            `Summarized (${e.direction}): msgs ${e.messageCountBefore}→${e.messageCountAfter}`,
            theme,
          ),
        );
        break;
    }
    if (!isJournalClosed()) {
      await originalAppend(event);
    }
  };

  return {
    resetForNewTurn: () => {
      lastInnerTurnRestarted = 0;
      resetInnerTurnStreamState();
    },
    flushLineBreak,
    getStreamedTextThisTurn: () => streamedTextThisTurn,
    clearPendingNonStreamedText: () => {
      pendingNonStreamedText = null;
    },
    clearPendingCalls: () => {
      pendingCalls.clear();
      toolLineBuffers.clear();
    },
    dispose: () => {
      unsubscribeStreaming?.();
    },
  };
}
