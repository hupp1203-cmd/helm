import { describe, it, expect } from "vitest";
import { createBashTool, registerBashTool } from "./bash-tool.js";
import { BashSafety } from "./bash-safety.js";
import { WorkspaceGuard } from "./workspace-guard.js";
import { ToolRuntime } from "./tool-runtime.js";
import { PermissionRuntime } from "./permission-runtime.js";
import { RiskLevel } from "@helm/core";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

function setupWorkspace(): { dir: string; guard: WorkspaceGuard; safety: BashSafety } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-bt-"));
  const guard = new WorkspaceGuard(dir);
  const safety = new BashSafety(guard);
  return { dir, guard, safety };
}

function cleanup(dir: string) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── bash tool ───────────────────────────────────────────────────────────────

describe("bash tool", () => {
  it("executes a simple command and captures stdout", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const result = await tool.execute({ command: "echo hello world" });
      const parsed = JSON.parse(result);
      expect(parsed.exitCode).toBe(0);
      expect(parsed.stdout.trim()).toBe("hello world");
      expect(parsed.stderr).toBe("");
    } finally {
      cleanup(dir);
    }
  });

  it("captures stderr on command failure", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const result = await tool.execute({ command: "ls nonexistent-path-dir" });
      const parsed = JSON.parse(result);
      expect(parsed.exitCode).not.toBe(0);
      expect(parsed.stderr.length).toBeGreaterThan(0);
    } finally {
      cleanup(dir);
    }
  });

  it("works in workspace directory by default", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "test.txt"), "test content");
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const result = await tool.execute({ command: "cat test.txt" });
      const parsed = JSON.parse(result);
      expect(parsed.exitCode).toBe(0);
      expect(parsed.stdout.trim()).toBe("test content");
    } finally {
      cleanup(dir);
    }
  });

  it("respects cwd option", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      const subDir = path.join(dir, "sub");
      fs.mkdirSync(subDir);
      fs.writeFileSync(path.join(subDir, "nested.txt"), "nested");
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const result = await tool.execute({ command: "cat nested.txt", cwd: "sub" });
      const parsed = JSON.parse(result);
      expect(parsed.exitCode).toBe(0);
      expect(parsed.stdout.trim()).toBe("nested");
    } finally {
      cleanup(dir);
    }
  });

  it("rejects cwd outside workspace", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const result = await tool.execute({ command: "ls", cwd: "../outside" });
      expect(result).toContain("Workspace escape blocked");
    } finally {
      cleanup(dir);
    }
  });

  it("rejects cwd that is not a directory", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      fs.writeFileSync(path.join(dir, "a-file.txt"), "data");
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const result = await tool.execute({ command: "ls", cwd: "a-file.txt" });
      expect(result).toContain("not a directory");
    } finally {
      cleanup(dir);
    }
  });

  it("rejects cwd that does not exist", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const result = await tool.execute({ command: "ls", cwd: "nowhere" });
      expect(result).toContain("not found");
    } finally {
      cleanup(dir);
    }
  });

  it("blocks dangerous command by BashSafety", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const result = await tool.execute({ command: "sudo rm -rf /" });
      expect(result).toContain("command blocked by safety");
    } finally {
      cleanup(dir);
    }
  });

  it("kills command after timeout", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const result = await tool.execute({
        command: "sleep 10",
        timeout: 500,
      });
      const parsed = JSON.parse(result);
      expect(parsed.killed).toBe(true);
      expect(parsed.exitCode).not.toBe(0);
    } finally {
      cleanup(dir);
    }
  });

  it("handles external signal cancellation", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const controller = new AbortController();
      // Abort immediately
      controller.abort();
      const result = await tool.execute(
        { command: "sleep 5" },
        controller.signal,
      );
      const parsed = JSON.parse(result);
      expect(parsed.killed).toBe(true);
    } finally {
      cleanup(dir);
    }
  });

  it("merges env variables with defaults", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const result = await tool.execute({
        command: "echo $HELM_TEST_VAR",
        env: { HELM_TEST_VAR: "custom-value" },
      });
      const parsed = JSON.parse(result);
      expect(parsed.exitCode).toBe(0);
      expect(parsed.stdout.trim()).toBe("custom-value");
    } finally {
      cleanup(dir);
    }
  });

  it("returns error for empty command", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const result = await tool.execute({ command: "" });
      expect(result).toContain("Error: command is required");
    } finally {
      cleanup(dir);
    }
  });

  // ── Integration ───────────────────────────────────────────────────────

  it("registers on ToolRuntime and is callable", async () => {
    const { dir } = setupWorkspace();
    try {
      const tr = new ToolRuntime();
      registerBashTool(tr, dir);
      expect(tr.has("bash")).toBe(true);
      expect(tr.list()).toHaveLength(1);

      const result = await tr.execute("bash", { command: "echo test" });
      const parsed = JSON.parse(result);
      expect(parsed.stdout.trim()).toBe("test");
    } finally {
      cleanup(dir);
    }
  });

  it("is blocked by PermissionRuntime", async () => {
    const { dir } = setupWorkspace();
    try {
      const pr = new PermissionRuntime();
      pr.deny({
        pattern: "bash",
        riskLevel: RiskLevel.CRITICAL,
        description: "no bash allowed",
      });

      const tr = new ToolRuntime(pr);
      registerBashTool(tr, dir);

      const result = await tr.execute("bash", { command: "echo test" });
      expect(result).toContain("permission denied");
      expect(result).toContain("no bash allowed");
    } finally {
      cleanup(dir);
    }
  });

  it("filters host secret env vars from child process", async () => {
    const { dir, guard, safety } = setupWorkspace();
    const orig = process.env.MY_TEST_API_KEY;
    process.env.MY_TEST_API_KEY = "super-secret-value";
    try {
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const result = await tool.execute({ command: "echo ${MY_TEST_API_KEY:-UNSET}" });
      const parsed = JSON.parse(result);
      expect(parsed.exitCode).toBe(0);
      expect(parsed.stdout.trim()).toBe("UNSET");
    } finally {
      if (orig === undefined) delete process.env.MY_TEST_API_KEY;
      else process.env.MY_TEST_API_KEY = orig;
      cleanup(dir);
    }
  });

  it("rejects dangerous env overrides like NODE_OPTIONS and PATH", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const r1 = await tool.execute({ command: "echo hi", env: { NODE_OPTIONS: "--require=x" } });
      expect(r1).toContain("not allowed");
      const r2 = await tool.execute({ command: "echo hi", env: { PATH: "." } });
      expect(r2).toContain("not allowed");
    } finally {
      cleanup(dir);
    }
  });

  it("validates timeout argument", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      expect(await tool.execute({ command: "echo hi", timeout: 0 })).toContain("positive number");
      expect(await tool.execute({ command: "echo hi", timeout: -5 })).toContain("positive number");
      expect(await tool.execute({ command: "echo hi", timeout: NaN })).toContain("positive number");
    } finally {
      cleanup(dir);
    }
  });

  it("populates timedOut boolean accurately for normal, timeout, and abort outcomes", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      const tool = createBashTool({
        guard,
        safety,
        workspaceRoot: dir,
        forceKillDelayMs: 150,
      });

      const okRes = JSON.parse(await tool.execute({ command: "echo ok" }));
      expect(okRes.timedOut).toBe(false);
      expect(okRes.killed).toBe(false);

      const toRes = JSON.parse(await tool.execute({ command: "sleep 10", timeout: 150 }));
      expect(toRes.timedOut).toBe(true);
      expect(toRes.killed).toBe(true);

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 100);
      const abRes = JSON.parse(await tool.execute({ command: "sleep 10", timeout: 5000 }, ac.signal));
      expect(abRes.killed).toBe(true);
      expect(abRes.timedOut).toBe(false);
    } finally {
      cleanup(dir);
    }
  });

  it("escalates to SIGKILL and destroys streams so SIGTERM-trapping commands and stdio-inheriting grandchildren never hang", async () => {
    const { dir, guard, safety } = setupWorkspace();
    let stubbornPid: number | undefined;
    try {
      const pidFile = path.join(dir, "stubborn.pid");
      fs.writeFileSync(
        path.join(dir, "stubborn.mjs"),
        [
          'import { writeFileSync } from "node:fs";',
          'process.on("SIGTERM", () => {});',
          'writeFileSync("stubborn.pid", String(process.pid));',
          'setInterval(() => {}, 1000);',
        ].join("\n") + "\n",
      );
      fs.writeFileSync(
        path.join(dir, "grandchild.mjs"),
        [
          'import { spawn } from "node:child_process";',
          'spawn("sleep", ["3"], { detached: true, stdio: "inherit" }).unref();',
          'setInterval(() => {}, 1000);',
        ].join("\n"),
      );

      const tool = createBashTool({
        guard,
        safety,
        workspaceRoot: dir,
        forceKillDelayMs: 120,
        forceSettleDelayMs: 80,
      });

      const t0 = Date.now();
      const stubborn = JSON.parse(
        await tool.execute({
          command: "node stubborn.mjs",
          timeout: 250,
        }),
      );
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(stubborn.timedOut).toBe(true);
      expect(stubborn.killed).toBe(true);

      // Verify the SIGTERM-trapping child process was actually killed via SIGKILL (no orphan leak)
      stubbornPid = Number(fs.readFileSync(pidFile, "utf-8").trim());
      expect(Number.isInteger(stubbornPid) && stubbornPid > 0).toBe(true);
      const deadline = Date.now() + 500;
      let isGone = false;
      while (Date.now() < deadline) {
        try {
          process.kill(stubbornPid, 0);
          await new Promise((r) => setTimeout(r, 20));
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ESRCH") {
            isGone = true;
            break;
          }
          throw err;
        }
      }
      expect(isGone).toBe(true);

      // Detached grandchild inheriting stdio must not hang bash after timeout
      const t1 = Date.now();
      const grandchild = JSON.parse(
        await tool.execute({
          command: "node grandchild.mjs",
          timeout: 200,
        }),
      );
      expect(Date.now() - t1).toBeLessThan(1500);
      expect(grandchild.timedOut).toBe(true);
      expect(grandchild.killed).toBe(true);
    } finally {
      if (stubbornPid !== undefined) {
        try {
          process.kill(stubbornPid, "SIGKILL");
        } catch {
          // already dead
        }
      }
      cleanup(dir);
    }
  });

  it("supports background: true with full guard/safety checks and bash_output/bash_kill tools", async () => {
    const { BackgroundTaskManager } = await import("./background-tasks.js");
    const { registerBackgroundTools, BASH_TOOL_RISK_LEVEL, BACKGROUND_TOOL_RISK_LEVELS } =
      await import("./bash-tool.js");

    const { dir } = setupWorkspace();
    const bgManager = new BackgroundTaskManager({ forceKillDelayMs: 120 });
    try {
      // Without bgManager, background: true returns a clear error
      const trNoBg = new ToolRuntime();
      registerBashTool(trNoBg, dir);
      expect(
        await trNoBg.execute("bash", { command: "echo hi", background: true }),
      ).toContain("background execution is not enabled");

      // With bgManager + registerBackgroundTools
      const tr = new ToolRuntime();
      registerBashTool(tr, dir, bgManager);
      registerBackgroundTools(tr, bgManager);

      expect(tr.has("bash")).toBe(true);
      expect(tr.has("bash_output")).toBe(true);
      expect(tr.has("bash_kill")).toBe(true);
      expect(tr.get("bash_output")?.riskLevel).toBe(RiskLevel.LOW);
      expect(tr.get("bash_kill")?.riskLevel).toBe(RiskLevel.HIGH);
      expect(BACKGROUND_TOOL_RISK_LEVELS).toEqual({
        bash_output: RiskLevel.LOW,
        bash_kill: RiskLevel.HIGH,
      });
      expect(BASH_TOOL_RISK_LEVEL.bash).toBe(RiskLevel.CRITICAL);

      // Guard and safety checks still block dangerous background commands
      expect(
        await tr.execute("bash", { command: "sudo rm -rf /", background: true }),
      ).toContain("command blocked by safety");
      expect(
        await tr.execute("bash", { command: "ls", cwd: "../outside", background: true }),
      ).toContain("Workspace escape blocked");
      expect(bgManager.list()).toHaveLength(0);

      // Start a quick background task and wait for its output
      const started = JSON.parse(
        await tr.execute("bash", {
          command: "echo a && echo b && echo c",
          background: true,
        }),
      );
      expect(started.background).toBe(true);
      expect(started.taskId).toBe("bg-1");

      const out = JSON.parse(
        await tr.execute("bash_output", {
          taskId: started.taskId,
          waitMs: 3000,
          tailLines: 2,
        }),
      );
      expect(out.status).toBe("exited");
      expect(out.exitCode).toBe(0);
      expect(out.stdout).toBe("b\nc\n");

      // Start a long-running background task and kill it via bash_kill
      const sleeper = JSON.parse(
        await tr.execute("bash", { command: "sleep 30", background: true }),
      );
      expect(bgManager.runningCount()).toBe(1);

      const killed = JSON.parse(
        await tr.execute("bash_kill", { taskId: sleeper.taskId }),
      );
      expect(killed.taskId).toBe(sleeper.taskId);
      expect(killed.status).toBe("killed");
      expect(bgManager.runningCount()).toBe(0);

      // Validation & unknown task errors
      expect(await tr.execute("bash_output", { taskId: "bg-nope" })).toContain("not found");
      expect(await tr.execute("bash_output", { taskId: "bg-1", tailLines: -1 })).toContain("non-negative integer");
      expect(await tr.execute("bash_output", { taskId: "bg-1", waitMs: -5 })).toContain("non-negative number");
      expect(await tr.execute("bash_kill", { taskId: "bg-nope" })).toContain("not found");
    } finally {
      await bgManager.killAll();
      cleanup(dir);
    }
  });

  it("streams decoded stdout and stderr chunks in real time via ToolExecutionContext.onOutput and stops once truncated", async () => {
    const { dir, guard, safety } = setupWorkspace();
    try {
      fs.writeFileSync(
        path.join(dir, "emit.mjs"),
        [
          'process.stdout.write("chunk-1\\n");',
          'process.stderr.write("err-1\\n");',
          'setTimeout(() => {',
          '  process.stdout.write("chunk-2\\n");',
          '}, 25);',
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(dir, "flood.mjs"),
        'const block = "x".repeat(64 * 1024); for (let i = 0; i < 6; i++) process.stdout.write(block);\n',
      );

      const tool = createBashTool({ guard, safety, workspaceRoot: dir });
      const seen: Array<{ stream: "stdout" | "stderr"; text: string }> = [];
      const res = JSON.parse(
        await tool.execute(
          { command: "node emit.mjs" },
          undefined,
          { onOutput: (chunk) => seen.push(chunk) },
        ),
      );
      expect(res.exitCode).toBe(0);
      const streamedOut = seen
        .filter((c) => c.stream === "stdout")
        .map((c) => c.text)
        .join("");
      const streamedErr = seen
        .filter((c) => c.stream === "stderr")
        .map((c) => c.text)
        .join("");
      expect(streamedOut).toBe("chunk-1\nchunk-2\n");
      expect(streamedErr).toBe("err-1\n");

      // Truncated output stops forwarding to onOutput beyond 256KB
      let floodChars = 0;
      const floodRes = JSON.parse(
        await tool.execute(
          { command: "node flood.mjs" },
          undefined,
          {
            onOutput: ({ stream, text }) => {
              if (stream === "stdout") floodChars += text.length;
            },
          },
        ),
      );
      expect(floodRes.exitCode).toBe(0);
      expect(floodRes.stdout).toContain("[Output truncated — exceeded size limit]");
      expect(floodChars).toBe(256 * 1024);
    } finally {
      cleanup(dir);
    }
  });
});
