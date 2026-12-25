import { describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JsonlJournal, RiskLevel, StreamingBus } from "@helm/core";
import { PermissionRuntime, WorkspaceGuard } from "@helm/runtime";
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
import { createStreamAndJournalController, formatSubagentEvent } from "./repl-journal.js";
import { buildPreApprovalDiff, createApprovalHandler } from "./repl-approval.js";
import {
  MultilineContinuationBuffer,
  completeAtPath,
  completeSlashInput,
} from "./repl-input.js";
import { TurnStateMachine } from "./state-machine.js";
import { SessionStore } from "./session-store.js";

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
    // Git write tools must NEVER be auto-allowed in READ_ONLY_BUILTINS
    expect(READ_ONLY_BUILTINS.has("git_status")).toBe(true);
    expect(READ_ONLY_BUILTINS.has("git_diff")).toBe(true);
    expect(READ_ONLY_BUILTINS.has("git_log")).toBe(true);
    expect(READ_ONLY_BUILTINS.has("git_branch")).toBe(false);
    expect(READ_ONLY_BUILTINS.has("git_stage")).toBe(false);
    expect(READ_ONLY_BUILTINS.has("git_commit")).toBe(false);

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

  it("parseReplArgs parses Sprint 2 & Sprint 3 flags and settings defaults cleanly", () => {
    const parsed = parseReplArgs(
      [
        "--provider=cloudbase-anthropic",
        "--fallback-provider=anthropic",
        "--prompt-cache",
        "--no-tool-stream",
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
    expect(parsed.promptCaching).toBe(true);
    expect(parsed.noToolStream).toBe(true);
    expect(parsed.reasoningEffort).toBe("high");
    expect(parsed.stream).toBe(false);
    expect(parsed.toolTimeoutMs).toBe(4500);
    expect(parsed.retries).toBe(0);

    const fromSettings = parseReplArgs(["--no-prompt-cache"], {
      provider: "anthropic",
      promptCaching: true,
      noToolStream: true,
      reasoningEffort: "low",
      stream: false,
      toolTimeoutMs: 7500,
    });
    expect(fromSettings.providerKind).toBe("anthropic");
    expect(fromSettings.promptCaching).toBe(false);
    expect(fromSettings.noToolStream).toBe(true);
    expect(fromSettings.reasoningEffort).toBe("low");
    expect(fromSettings.stream).toBe(false);
    expect(fromSettings.toolTimeoutMs).toBe(7500);
  });

  it("visLen/padVis/truncVis handle CJK, emoji, SGR colors, and OSC hyperlinks accurately", () => {
    const osc = "\x1b]8;;https://example.com\x07你好\x1b]8;;\x07";
    expect(visLen(osc)).toBe(4);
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

  it("formats argsPreview and summaries for Sprint 2 & Sprint 3 tools (bg bash, apply_patch, git_branch/stage/commit)", () => {
    expect(argsPreview({ taskId: "bg-1", tailLines: 20 })).toBe("(bg-1)");
    expect(argsPreview({ action: "create", name: "feat/x" })).toBe("(feat/x)");
    expect(argsPreview({ paths: ["a.ts", "b.ts"] })).toBe('(["a.ts","b.ts"])');
    expect(argsPreview({ message: "feat: ship it" })).toBe("(feat: ship it)");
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
        "git_branch",
        JSON.stringify({ action: "list", current: "main", branches: ["main", "feat/x"] }),
      ),
    ).toBe("2 branches (current: main)");
    expect(
      formatToolSummary(
        "git_branch",
        JSON.stringify({ action: "create", branch: "feat/x", created: true }),
      ),
    ).toBe("created branch feat/x");
    expect(
      formatToolSummary(
        "git_branch",
        JSON.stringify({ action: "checkout", branch: "feat/x", checkedOut: true }),
      ),
    ).toBe("checked out feat/x");
    expect(
      formatToolSummary(
        "git_stage",
        JSON.stringify({ staged: ["src/a.ts", "src/b.ts"] }),
      ),
    ).toBe("staged 2 files (src/a.ts, …)");
    expect(
      formatToolSummary(
        "git_commit",
        JSON.stringify({ committed: true, shortHash: "abc1234", message: "feat: test", files: ["a.ts"] }),
      ),
    ).toBe('committed abc1234 "feat: test" (1 file)');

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

  it("buildPreApprovalDiff & createApprovalHandler preview diffs for write/edit/multi_edit/apply_patch and handle [y/N/a/d]", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-approval-"));
    try {
      const guard = new WorkspaceGuard(dir);
      writeFileSync(join(dir, "app.ts"), "const x = 1;\nconst y = 2;\n", "utf-8");

      const editDiff = buildPreApprovalDiff(
        "edit",
        { filePath: "app.ts", oldString: "const x = 1;", newString: "const x = '$& $$';" },
        guard,
        dir,
      );
      expect(editDiff).toContain("-const x = 1;");
      expect(editDiff).toContain("+const x = '$& $$';");

      const multiDiff = buildPreApprovalDiff(
        "multi_edit",
        {
          filePath: "app.ts",
          edits: [
            { oldString: "const x = 1;", newString: "const x = '$$10';" },
            { oldString: "const y = 2;", newString: "const y = '$&20';" },
          ],
        },
        guard,
        dir,
      );
      expect(multiDiff).toContain("+const x = '$$10';");
      expect(multiDiff).toContain("+const y = '$&20';");

      const writeNewDiff = buildPreApprovalDiff(
        "write",
        { filePath: "new.ts", content: "export const ok = true;\n" },
        guard,
        dir,
      );
      expect(writeNewDiff).toContain("+export const ok = true;");

      const patchDiff = buildPreApprovalDiff(
        "apply_patch",
        { patch: "--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-const x = 1;\n+const x = 9;" },
        guard,
        dir,
      );
      expect(patchDiff).toContain("+const x = 9;");

      // Outside workspace returns null safely
      expect(buildPreApprovalDiff("write", { filePath: "../../evil.txt", content: "x" }, guard, dir)).toBeNull();

      // Interactive [d] -> full diff -> [a] -> allow for session
      const promptsSeen: string[] = [];
      const answers = ["d", "a"];
      const permRuntime = new PermissionRuntime();
      const sm = new TurnStateMachine();
      sm.send("sending");
      sm.send("running");
      const status = createStatusController();
      const handler = createApprovalHandler({
        isTTY: true,
        isClosing: () => false,
        status,
        sm,
        permissionRuntime: permRuntime,
        workspaceGuard: guard,
        workspaceRoot: dir,
        getActiveTurnController: () => null,
        setPendingApproval: () => {},
        promptUser: async (promptText) => {
          promptsSeen.push(promptText);
          return answers.shift() ?? "n";
        },
      });

      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const approved = await handler({
          toolName: "edit",
          args: { filePath: "app.ts", oldString: "const x = 1;", newString: "const x = 42;" },
          riskLevel: RiskLevel.MEDIUM,
          reason: "File edit requires approval",
        });
        expect(approved).toBe(true);
        expect(promptsSeen[0]).toContain("[y/N/a(lways)/d(iff)]");
        expect(promptsSeen[1]).toContain("[y/N/a(lways)]");
        expect(permRuntime.check("edit", {}).allowed).toBe(true);
      } finally {
        logSpy.mockRestore();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("completeAtPath, completeSlashInput, and MultilineContinuationBuffer work cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-tab-complete-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, ".git"), { recursive: true });
      writeFileSync(join(dir, ".gitignore"), "ignored.log\n", "utf-8");
      writeFileSync(join(dir, "src", "alpha.ts"), "export const a = 1;\n", "utf-8");
      writeFileSync(join(dir, "src", "alpine.ts"), "export const b = 2;\n", "utf-8");
      writeFileSync(join(dir, "ignored.log"), "secret\n", "utf-8");
      const guard = new WorkspaceGuard(dir);

      // @path directory completion
      const dirRes = completeAtPath("check @sr", 9, dir, guard);
      expect(dirRes.replacementLine).toBe("check @src/");

      // @path LCP completion inside directory
      const lcpRes = completeAtPath("read @src/al", 12, dir, guard);
      expect(lcpRes.matches).toEqual(["src/alpha.ts", "src/alpine.ts"]);
      expect(lcpRes.replacementLine).toBe("read @src/alp");

      // .gitignore respected & traversal blocked
      expect(completeAtPath("@ign", 4, dir, guard).matches).toEqual([]);
      expect(completeAtPath("@../../etc", 10, dir, guard).matches).toEqual([]);

      // Slash subcommand completion
      expect(completeSlashInput("/theme d", ["/theme", "/plan"]).replacementLine).toBe("/theme dark");
      expect(completeSlashInput("/mode auto-a", ["/mode"]).replacementLine).toBe("/mode auto-approve");
      expect(completeSlashInput("/bg k", ["/bg"]).matches).toEqual(["kill", "kill-all"]);
      expect(completeSlashInput("/bg k", ["/bg"]).replacementLine).toBe("/bg kill");
      expect(completeSlashInput("/checkpoint r", ["/checkpoint"]).replacementLine).toBe("/checkpoint restore");
      expect(completeSlashInput("/hooks t", ["/hooks"]).replacementLine).toBe("/hooks trust");

      // Multiline trailing backslash continuation
      const ml = new MultilineContinuationBuffer();
      expect(ml.push("first line \\")).toEqual({ complete: false });
      expect(ml.active).toBe(true);
      expect(ml.push("second line \\")).toEqual({ complete: false });
      expect(ml.push("third line")).toEqual({
        complete: true,
        text: "first line \nsecond line \nthird line",
      });
      expect(ml.active).toBe(false);
      // Even number of trailing backslashes does NOT continue
      expect(ml.push("literal \\\\")).toEqual({ complete: true, text: "literal \\\\" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stream-journal deduplicates non-streaming final assistant:text and gates tool_output_delta on isTTY && enableToolStream", async () => {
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
        isTTY: true,
        enableToolStream: true,
      });

      // Live tool_output_delta emitted in TTY mode
      bus.emit({
        type: "tool_output_delta",
        toolCallId: "tc-stream-1",
        toolName: "bash",
        stream: "stdout",
        text: "step 1\npartial",
      });
      expect(emitted.some((l) => l.includes("step 1"))).toBe(true);

      // Inner turn 0: intermediate narration before tool call prints when tool:call arrives
      await journal.append({
        type: "assistant:text",
        runId: "r1",
        turnIndex: 0,
        content: "Checking file first...",
        timestamp: Date.now(),
      });
      expect(emitted.some((l) => l.includes("Checking file first..."))).toBe(false);

      await journal.append({
        type: "tool:call",
        runId: "r1",
        turnIndex: 0,
        toolName: "read",
        toolCallId: "tc-stream-1",
        args: { filePath: "a.txt" },
        timestamp: Date.now(),
      });
      expect(emitted.some((l) => l.includes("Checking file first..."))).toBe(true);

      await journal.append({
        type: "tool:result",
        runId: "r1",
        turnIndex: 0,
        toolName: "read",
        toolCallId: "tc-stream-1",
        output: JSON.stringify({ path: "a.txt", content: "hi", totalLines: 1 }),
        timestamp: Date.now(),
      });
      // Buffered tail "partial" flushed before tool card
      expect(emitted.some((l) => l.includes("partial"))).toBe(true);

      // Final non-streamed reply is NOT emitted directly by journal interceptor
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

      // Non-TTY controller suppresses tool_output_delta cleanly
      const nonTtyEmitted: string[] = [];
      const status2 = createStatusController();
      vi.spyOn(status2, "emit").mockImplementation((line) => nonTtyEmitted.push(line));
      const bus2 = new StreamingBus();
      const ctrl2 = createStreamAndJournalController({
        journal,
        streamingBus: bus2,
        status: status2,
        getTurnCount: () => 1,
        getShowThinking: () => false,
        isTurnAborted: () => false,
        isJournalClosed: () => false,
        isTTY: false,
        enableToolStream: true,
      });
      bus2.emit({
        type: "tool_output_delta",
        toolCallId: "tc-2",
        toolName: "bash",
        stream: "stdout",
        text: "hidden in non-tty\n",
      });
      expect(nonTtyEmitted).toHaveLength(0);
      ctrl2.dispose();
    } finally {
      await journal.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("SessionStore.search and SessionStore.prune filter and prune sessions atomically", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-session-sp-"));
    try {
      const store = new SessionStore(dir);
      const now = Date.parse("2026-12-25T00:00:00.000Z");
      store.save({
        id: "s-old",
        title: "Old migration",
        workspaceRoot: "/ws",
        provider: "anthropic",
        model: "claude-sonnet-4",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        turnCount: 1,
        costUsd: 0.01,
        messages: [{ role: "user", content: "Migrate database schema" }],
      });
      store.save({
        id: "s-mid",
        title: "UI polish",
        workspaceRoot: "/ws",
        provider: "anthropic",
        model: "claude-sonnet-4",
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
        turnCount: 2,
        costUsd: 0.02,
        messages: [{ role: "user", content: "Fix dark theme contrast" }],
      });
      store.save({
        id: "s-new",
        title: "API work",
        workspaceRoot: "/ws",
        provider: "anthropic",
        model: "claude-sonnet-4",
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T00:00:00.000Z",
        turnCount: 3,
        costUsd: 0.03,
        messages: [{ role: "user", content: "Add GraphQL resolver" }],
      });

      // Search hits message content as well as title
      expect(store.search("graphql").map((e) => e.id)).toEqual(["s-new"]);
      expect(store.search("migration").map((e) => e.id)).toEqual(["s-old"]);

      // Prune olderThanDays=10 removes s-old only
      const p1 = store.prune({ olderThanDays: 10, nowMs: now });
      expect(p1.removed).toEqual(["s-old"]);
      expect(p1.kept).toBe(2);

      // Prune keep=1 removes s-mid, keeping s-new
      const p2 = store.prune({ keep: 1, nowMs: now });
      expect(p2.removed).toEqual(["s-mid"]);
      expect(p2.kept).toBe(1);
      expect(store.list().map((e) => e.id)).toEqual(["s-new"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parseReplArgs parses --subagent-timeout and --subagent-max-cost flags and settings", () => {
    const cli = parseReplArgs([
      "--subagent",
      "--subagent-max-depth=2",
      "--subagent-timeout=15000",
      "--subagent-max-cost=0.25",
    ]);
    expect(cli.subagent).toBe(true);
    expect(cli.subagentMaxDepth).toBe(2);
    expect(cli.subagentTimeoutMs).toBe(15000);
    expect(cli.subagentMaxCostUsd).toBe(0.25);

    const fromBase = parseReplArgs([], {
      subagent: true,
      subagentTimeoutMs: 30000,
      subagentMaxCostUsd: 0.5,
    });
    expect(fromBase.subagentTimeoutMs).toBe(30000);
    expect(fromBase.subagentMaxCostUsd).toBe(0.5);
  });

  it("formatSubagentEvent and handleSubagentEvent format lifecycle events cleanly without disturbing parent state", async () => {
    const rootId = "repl-root";

    // Spawn
    const spawnLine = formatSubagentEvent(
      {
        type: "subagent:spawn",
        runId: rootId,
        childRunId: "repl-root-s1",
        task: "Inspect auth module and report findings",
        timestamp: Date.now(),
      },
      rootId,
    );
    expect(spawnLine).toContain("🤖");
    expect(spawnLine).toContain("repl-root-s1");
    expect(spawnLine).toContain("Inspect auth module");

    // Child tool:result prints; root tool:result returns null
    const childToolLine = formatSubagentEvent(
      {
        type: "tool:result",
        runId: "repl-root-s1",
        turnIndex: 0,
        toolName: "read",
        output: JSON.stringify({ path: "src/auth.ts", content: "ok", totalLines: 10 }),
        timestamp: Date.now(),
      },
      rootId,
    );
    expect(childToolLine).toContain("↳ [repl-root-s1] read");

    expect(
      formatSubagentEvent(
        {
          type: "tool:result",
          runId: rootId,
          turnIndex: 0,
          toolName: "read",
          output: "ok",
          timestamp: Date.now(),
        },
        rootId,
      ),
    ).toBeNull();

    // Complete with turns, duration, cost, and timeout/budget annotations
    const okComplete = formatSubagentEvent(
      {
        type: "subagent:complete",
        runId: "repl-root-s1",
        parentRunId: rootId,
        exitCode: 0,
        summary: "done",
        turns: 2,
        durationMs: 1450,
        costUsd: 0.001234,
        timestamp: Date.now(),
      },
      rootId,
    );
    expect(okComplete).toContain("✓");
    expect(okComplete).toContain("2 turns");
    expect(okComplete).toContain("1.4s");
    expect(okComplete).toContain("$0.001234");

    const cappedComplete = formatSubagentEvent(
      {
        type: "subagent:complete",
        runId: "repl-root-s2",
        parentRunId: rootId,
        exitCode: 1,
        summary: "stopped",
        turns: 1,
        durationMs: 500,
        costUsd: 0.05,
        timedOut: true,
        budgetExceeded: true,
        timestamp: Date.now(),
      },
      rootId,
    );
    expect(cappedComplete).toContain("✗");
    expect(cappedComplete).toContain("timed out");
    expect(cappedComplete).toContain("budget exceeded");

    // Verify controller isolation: handleSubagentEvent does not alter streamedTextThisTurn or currentTool
    const dir = mkdtempSync(join(tmpdir(), "helm-sub-iso-"));
    const journal = new JsonlJournal(join(dir, "j.jsonl"));
    await journal.open();
    try {
      const emitted: string[] = [];
      const status = createStatusController();
      status.state.currentTool = "spawn_subagent";
      vi.spyOn(status, "emit").mockImplementation((line) => emitted.push(line));
      const ctrl = createStreamAndJournalController({
        journal,
        status,
        rootRunId: rootId,
        getTurnCount: () => 1,
        getShowThinking: () => false,
        isTurnAborted: () => false,
        isJournalClosed: () => false,
      });

      ctrl.handleSubagentEvent({
        type: "subagent:spawn",
        runId: rootId,
        childRunId: "repl-root-s1",
        task: "Quick check",
        timestamp: Date.now(),
      });
      ctrl.handleSubagentEvent({
        type: "tool:result",
        runId: "repl-root-s1",
        turnIndex: 0,
        toolName: "ls",
        output: JSON.stringify({ entries: [{ name: "a.ts", type: "file" }] }),
        timestamp: Date.now(),
      });
      expect(emitted).toHaveLength(2);
      expect(status.state.currentTool).toBe("spawn_subagent");
      expect(ctrl.getStreamedTextThisTurn()).toBe(false);
      ctrl.dispose();
    } finally {
      await journal.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mutes child text_delta, thinking_delta, and turn_start on shared streamingBus while a subagent is active and flushes line break on spawn", async () => {
    expect(VALID_PROVIDER_KINDS).toContain("gemini");
    expect(VALID_PRESET_KINDS).toContain("gemini");

    const dir = mkdtempSync(join(tmpdir(), "helm-sub-mute-"));
    const journal = new JsonlJournal(join(dir, "j.jsonl"));
    await journal.open();
    const stdoutWrites: string[] = [];
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(((chunk: string | Uint8Array) => {
        stdoutWrites.push(String(chunk));
        return true;
      }) as typeof process.stdout.write);

    try {
      const emitted: string[] = [];
      const status = createStatusController();
      vi.spyOn(status, "emit").mockImplementation((line) => emitted.push(line));
      const bus = new StreamingBus();
      const ctrl = createStreamAndJournalController({
        journal,
        streamingBus: bus,
        status,
        rootRunId: "root-1",
        getTurnCount: () => 1,
        getShowThinking: () => true,
        isTurnAborted: () => false,
        isJournalClosed: () => false,
      });

      // Parent streams partial narration (no trailing newline)
      bus.emit({ type: "text_delta", text: "Delegating task..." });
      expect(ctrl.getStreamedTextThisTurn()).toBe(true);

      // Subagent spawns -> flushes newline before spawn card & activates mute
      ctrl.handleSubagentEvent({
        type: "subagent:spawn",
        runId: "root-1",
        childRunId: "root-1-s1",
        task: "Read secret token",
        timestamp: Date.now(),
      });
      expect(stdoutWrites.join("")).toBe("Delegating task...\n");

      // While subagent is active, child deltas are completely muted
      const writesBeforeChild = stdoutWrites.length;
      bus.emit({ type: "turn_start", turnIndex: 1 });
      bus.emit({ type: "thinking_delta", text: "child internal thoughts" });
      bus.emit({ type: "text_delta", text: "CHILD_RAW_OUTPUT_SHOULD_NOT_LEAK" });
      expect(stdoutWrites.length).toBe(writesBeforeChild);
      expect(status.state.thinkingChars).toBe(0);
      expect(ctrl.getStreamedTextThisTurn()).toBe(true);

      // Subagent completes -> unmutes for parent's next streamed turn
      ctrl.handleSubagentEvent({
        type: "subagent:complete",
        runId: "root-1-s1",
        parentRunId: "root-1",
        exitCode: 0,
        summary: "done",
        turns: 1,
        durationMs: 250,
        costUsd: 0.0001,
        timestamp: Date.now(),
      });
      bus.emit({ type: "text_delta", text: "Parent final reply" });
      expect(stdoutWrites.join("")).toContain("Parent final reply");
      expect(stdoutWrites.join("")).not.toContain("CHILD_RAW_OUTPUT_SHOULD_NOT_LEAK");
      expect(stdoutWrites.join("")).not.toContain("child internal thoughts");
      ctrl.dispose();
    } finally {
      writeSpy.mockRestore();
      await journal.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
