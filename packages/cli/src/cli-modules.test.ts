import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JsonlJournal, StreamingBus } from "@helm/core";
import { WorkspaceGuard } from "@helm/runtime";
import { buildTheme } from "./theme.js";
import { renderStatusBar } from "./status-bar.js";
import { argsPreview, formatToolSummary } from "./transcript.js";
import {
  READ_ONLY_BUILTINS,
  VALID_PRESET_KINDS,
  VALID_PROVIDER_KINDS,
  getHelmVersion,
  loadScriptMessages,
  parseModelAnnotation,
} from "./cli-config.js";
import { parseReplArgs } from "./repl-args.js";
import {
  createStatusController,
  padVis,
  truncVis,
  visLen,
} from "./repl-ui.js";
import { extractApplyPatchPaths } from "./repl-turn.js";
import { createStreamAndJournalController } from "./repl-journal.js";

describe("CLI modular unit tests", () => {
  it("resolves package version, presets, READ_ONLY_BUILTINS, and model annotations", () => {
    const version = getHelmVersion();
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
    expect(version).not.toBe("0.0.0");

    expect(VALID_PROVIDER_KINDS).toContain("anthropic");
    expect(VALID_PROVIDER_KINDS).toContain("cloudbase-anthropic");
    expect(VALID_PRESET_KINDS).toContain("anthropic");
    expect(VALID_PRESET_KINDS).toContain("cloudbase-anthropic");

    expect(READ_ONLY_BUILTINS.has("bash_output")).toBe(true);
    expect(READ_ONLY_BUILTINS.has("bash_kill")).toBe(false);
    expect(READ_ONLY_BUILTINS.has("apply_patch")).toBe(false);

    expect(parseModelAnnotation("hy4-flash[1m]")).toEqual({
      model: "hy4-flash",
      rawModel: "hy4-flash[1m]",
      contextWindowHint: 1_000_000,
    });
    expect(parseModelAnnotation("claude-sonnet-4[200k]")).toEqual({
      model: "claude-sonnet-4",
      rawModel: "claude-sonnet-4[200k]",
      contextWindowHint: 200_000,
    });
    expect(parseModelAnnotation("gpt-4.1-mini")).toEqual({
      model: "gpt-4.1-mini",
      rawModel: "gpt-4.1-mini",
    });
  });

  it("loadScriptMessages preserves usage, finishReason, and thinkingSignature", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-script-load-"));
    try {
      const p = join(dir, "script.jsonl");
      writeFileSync(
        p,
        JSON.stringify({
          role: "assistant",
          content: "done",
          reasoningContent: "thought",
          thinkingSignature: "sig_abc",
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 5, cacheCreationTokens: 3 },
        }) + "\n",
      );
      const msgs = loadScriptMessages(p);
      expect(msgs).toHaveLength(1);
      expect(msgs[0]).toMatchObject({
        role: "assistant",
        content: "done",
        reasoningContent: "thought",
        thinkingSignature: "sig_abc",
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 5, cacheCreationTokens: 3 },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parseReplArgs parses Sprint 2 flags and settings defaults cleanly", () => {
    const parsed = parseReplArgs(
      [
        "--provider=cloudbase-anthropic",
        "--fallback-provider=anthropic",
        "--reasoning-effort=high",
        "--no-stream",
        "--tool-timeout=4500",
        "--retries=0",
      ],
      { model: "hy4-flash[1m]", toolTimeoutMs: 9000 },
    );
    expect(parsed.providerKind).toBe("cloudbase-anthropic");
    expect(parsed.fallbackProvider).toBe("anthropic");
    expect(parsed.model).toBe("hy4-flash[1m]");
    expect(parsed.reasoningEffort).toBe("high");
    expect(parsed.stream).toBe(false);
    expect(parsed.toolTimeoutMs).toBe(4500);
    expect(parsed.retries).toBe(0);

    const fromSettings = parseReplArgs([], {
      provider: "anthropic",
      reasoningEffort: "low",
      stream: false,
      toolTimeoutMs: 7500,
    });
    expect(fromSettings.providerKind).toBe("anthropic");
    expect(fromSettings.reasoningEffort).toBe("low");
    expect(fromSettings.stream).toBe(false);
    expect(fromSettings.toolTimeoutMs).toBe(7500);
  });

  it("visLen/padVis/truncVis handle CJK, emoji, SGR colors, and OSC hyperlinks accurately", () => {
    const osc = "\x1b]8;;https://example.com\x07你好\x1b]8;;\x07";
    expect(visLen(osc)).toBe(4); // 2 CJK chars = 4 columns
    expect(visLen("\x1b[32m🚀Hi\x1b[0m")).toBe(4);
    expect(visLen(padVis("你好", 6))).toBe(6);

    const truncated = truncVis("你好世界abc", 6);
    expect(visLen(truncated)).toBeLessThanOrEqual(6);
    expect(truncated.endsWith("…")).toBe(true);
    expect(truncated).toBe("你好…");

    const colored = "\x1b[31m你好世界\x1b[0m";
    const truncColored = truncVis(colored, 5);
    expect(visLen(truncColored)).toBeLessThanOrEqual(5);
    expect(truncColored).toContain("\x1b[31m");
    expect(truncColored.endsWith("…")).toBe(true);
  });

  it("createStatusController isolates state per session and dynamically syncs bgTasks", () => {
    let runningA = 2;
    const ctrlA = createStatusController(() => runningA);
    const ctrlB = createStatusController(() => 0);

    ctrlA.state.model = "claude-sonnet-4";
    ctrlA.state.mode = "plan";
    ctrlA.syncBgTasks();
    expect(ctrlA.state.bgTasks).toBe(2);
    expect(ctrlB.state.model).toBe("");
    expect(ctrlB.state.mode).toBe("interactive");
    expect(ctrlB.state.bgTasks).toBe(0);

    runningA = 0;
    ctrlA.syncBgTasks();
    expect(ctrlA.state.bgTasks).toBe(0);
  });

  it("renderStatusBar displays plan mode and bgTasks at >= 80 cols", () => {
    const t = buildTheme("no-color");
    const bar85 = renderStatusBar({
      theme: t,
      cols: 85,
      model: "claude-sonnet-4",
      mode: "plan",
      contextPct: 15,
      cost: 0.01,
      durationMs: 3000,
      currentTool: null,
      bgTasks: 3,
    });
    expect(bar85).toContain("plan");
    expect(bar85).toContain("3bg");
  });

  it("formats argsPreview and summaries for Sprint 2 tools (bg bash, bash_output, bash_kill, apply_patch, grep filesOnly)", () => {
    expect(argsPreview({ taskId: "bg-1", tailLines: 20 })).toBe("(bg-1)");
    expect(
      argsPreview({
        patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-1\n+2\n",
      }),
    ).toBe("(src/a.ts (+1 more))");

    expect(
      formatToolSummary(
        "bash",
        JSON.stringify({ background: true, taskId: "bg-1", pid: 4321, status: "running" }),
      ),
    ).toBe("started bg-1 (pid 4321) [running]");

    expect(
      formatToolSummary(
        "bash_output",
        JSON.stringify({ id: "bg-1", status: "exited", exitCode: 0, stdout: "server ready\n", stderr: "" }),
      ),
    ).toBe("bg-1 [exited, exit 0]: server ready");

    expect(
      formatToolSummary(
        "bash_kill",
        JSON.stringify({ taskId: "bg-1", status: "killed", pid: 4321 }),
      ),
    ).toBe("bg-1 killed (pid 4321)");

    expect(
      formatToolSummary(
        "apply_patch",
        JSON.stringify({
          applied: true,
          filesChanged: 2,
          files: [
            { path: "a.ts", action: "modified", hunksApplied: 1, linesAdded: 2, linesRemoved: 1 },
            { path: "b.ts", action: "created", hunksApplied: 1, linesAdded: 5, linesRemoved: 0 },
          ],
        }),
      ),
    ).toBe("2 files patched: a.ts +2/-1, b.ts (new +5)");

    expect(
      formatToolSummary(
        "grep",
        JSON.stringify({ filesOnly: true, count: 3, totalMatches: 7, files: [] }),
      ),
    ).toBe("3 files (7 matches)");
  });

  it("extractApplyPatchPaths parses multi-file unified diffs and ignores /dev/null & outside-workspace paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-patch-paths-"));
    try {
      const guard = new WorkspaceGuard(dir);
      const patch = [
        "--- a/mod.txt",
        "+++ b/mod.txt",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "--- /dev/null",
        "+++ b/created.txt",
        "@@ -0,0 +1 @@",
        "+hello",
        "--- a/deleted.txt",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-bye",
        "--- a/../../etc/passwd",
        "+++ b/../../etc/passwd",
        "@@ -1 +1 @@",
        "-x",
        "+y",
      ].join("\n");

      const paths = extractApplyPatchPaths(patch, guard);
      expect(paths).toEqual([
        resolve(dir, "mod.txt"),
        resolve(dir, "created.txt"),
        resolve(dir, "deleted.txt"),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stream-journal deduplicates non-streaming final assistant:text while flushing intermediate narration before tool:call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-journal-dedup-"));
    const journalPath = join(dir, "j.jsonl");
    const journal = new JsonlJournal(journalPath);
    await journal.open();
    try {
      const emitted: string[] = [];
      const status = createStatusController();
      vi.spyOn(status, "emit").mockImplementation((line) => emitted.push(line));
      const bus = new StreamingBus();

      const ctrl = createStreamAndJournalController({
        journal,
        streamingBus: bus,
        status,
        getTurnCount: () => 1,
        getShowThinking: () => false,
        isTurnAborted: () => false,
        isJournalClosed: () => false,
      });

      // Inner turn 0: intermediate narration before tool call SHOULD print when tool:call arrives
      await journal.append({
        type: "assistant:text",
        runId: "r1",
        turnIndex: 0,
        content: "Checking file first...",
        timestamp: Date.now(),
      });
      expect(emitted).toHaveLength(0);

      await journal.append({
        type: "tool:call",
        runId: "r1",
        turnIndex: 0,
        toolName: "read",
        args: { filePath: "a.txt" },
        timestamp: Date.now(),
      });
      expect(emitted.some((l) => l.includes("Checking file first..."))).toBe(true);

      await journal.append({
        type: "tool:result",
        runId: "r1",
        turnIndex: 0,
        toolName: "read",
        output: JSON.stringify({ path: "a.txt", content: "hi", totalLines: 1 }),
        timestamp: Date.now(),
      });

      // Inner turn 1: final reply (no following tool:call) must NOT be printed by journal interceptor
      const beforeFinal = emitted.length;
      await journal.append({
        type: "assistant:text",
        runId: "r1",
        turnIndex: 1,
        content: "Final non-streamed answer",
        timestamp: Date.now(),
      });
      expect(emitted.length).toBe(beforeFinal);
      ctrl.clearPendingNonStreamedText();
      ctrl.dispose();
    } finally {
      await journal.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
