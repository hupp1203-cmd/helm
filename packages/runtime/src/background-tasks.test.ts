import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BackgroundTaskManager } from "./background-tasks.js";

describe("BackgroundTaskManager", () => {
  const managers: BackgroundTaskManager[] = [];
  const tmpDirs: string[] = [];

  function makeManager(opts?: ConstructorParameters<typeof BackgroundTaskManager>[0]) {
    const mgr = new BackgroundTaskManager(opts);
    managers.push(mgr);
    return mgr;
  }

  function makeTmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-bg-"));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (managers.length > 0) {
      const mgr = managers.pop()!;
      await mgr.killAll();
    }
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts tasks with sequential IDs and tracks lifecycle to exit", async () => {
    const dir = makeTmpDir();
    const mgr = makeManager();

    const t1 = mgr.start("echo one && echo err1 >&2", { cwd: dir, env: process.env });
    const t2 = mgr.start("echo two", { cwd: dir, env: process.env });

    expect(t1.id).toBe("bg-1");
    expect(t2.id).toBe("bg-2");
    expect(t1.pid).toBeTypeOf("number");
    expect(t1.cwd).toBe(dir);
    expect(t1.command).toBe("echo one && echo err1 >&2");
    expect(mgr.list()).toHaveLength(2);

    const out1 = await mgr.getOutput(t1.id, { waitMs: 3000 });
    const out2 = await mgr.getOutput(t2.id, { waitMs: 3000 });

    expect(out1).toBeDefined();
    expect(out1!.status).toBe("exited");
    expect(out1!.exitCode).toBe(0);
    expect(out1!.stdout.trim()).toBe("one");
    expect(out1!.stderr.trim()).toBe("err1");
    expect(out1!.endedAt).toBeTypeOf("number");
    expect(out1!.stdoutTruncated).toBe(false);
    expect(out1!.stderrTruncated).toBe(false);

    expect(out2!.status).toBe("exited");
    expect(out2!.stdout.trim()).toBe("two");
    expect(mgr.runningCount()).toBe(0);
    expect(mgr.get(t1.id)?.status).toBe("exited");
    expect(mgr.get("bg-999")).toBeUndefined();
    expect(await mgr.getOutput("bg-999")).toBeUndefined();
  });

  it("waitMs resolves early when task exits and returns running output when waitMs elapses", async () => {
    const dir = makeTmpDir();
    const mgr = makeManager();

    // Fast exit resolves much earlier than waitMs=5000
    const fast = mgr.start("echo fast", { cwd: dir, env: process.env });
    const t0 = Date.now();
    const fastOut = await mgr.getOutput(fast.id, { waitMs: 5000 });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(fastOut!.status).toBe("exited");
    expect(fastOut!.stdout.trim()).toBe("fast");

    // Long task times out waitMs while still running
    const slow = mgr.start("echo started; sleep 10", { cwd: dir, env: process.env });
    const slowOut = await mgr.getOutput(slow.id, { waitMs: 120 });
    expect(slowOut!.status).toBe("running");
    expect(slowOut!.exitCode).toBeNull();
    expect(mgr.runningCount()).toBe(1);
  });

  it("getOutput resolves immediately when AbortSignal aborts during waitMs", async () => {
    const dir = makeTmpDir();
    const mgr = makeManager();
    const task = mgr.start("sleep 10", { cwd: dir, env: process.env });

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);

    const t0 = Date.now();
    const out = await mgr.getOutput(task.id, { waitMs: 10_000, signal: ac.signal });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(out!.status).toBe("running");
  });

  it("supports tailLines on stdout and stderr", async () => {
    const dir = makeTmpDir();
    const mgr = makeManager();
    const task = mgr.start(
      "printf 'l1\\nl2\\nl3\\nl4\\n'; printf 'e1\\ne2\\ne3\\n' >&2",
      { cwd: dir, env: process.env },
    );

    const tail2 = await mgr.getOutput(task.id, { waitMs: 3000, tailLines: 2 });
    expect(tail2!.stdout).toBe("l3\nl4\n");
    expect(tail2!.stderr).toBe("e2\ne3\n");

    const tail0 = await mgr.getOutput(task.id, { tailLines: 0 });
    expect(tail0!.stdout).toBe("");
    expect(tail0!.stderr).toBe("");
  });

  it("ring-buffers stdout/stderr up to maxOutputBytes preserving trailing data and valid UTF-8", async () => {
    const dir = makeTmpDir();
    const mgr = makeManager();

    // Emit 200 bytes of multi-byte UTF-8 + ASCII trailer into a 40-byte ring buffer
    const task = mgr.start(
      "node -e 'process.stdout.write(\"😀\".repeat(30) + \"TAIL_END\")'",
      { cwd: dir, env: process.env, maxOutputBytes: 40 },
    );

    const out = await mgr.getOutput(task.id, { waitMs: 3000 });
    expect(out!.status).toBe("exited");
    expect(out!.stdoutTruncated).toBe(true);
    expect(Buffer.byteLength(out!.stdout, "utf8")).toBeLessThanOrEqual(40);
    expect(out!.stdout.endsWith("TAIL_END")).toBe(true);
    expect(out!.stdout).not.toContain("\uFFFD");

    // Exact-fit output should NOT falsely set stdoutTruncated
    const exact = mgr.start(
      "node -e 'process.stdout.write(\"1234567890\")'",
      { cwd: dir, env: process.env, maxOutputBytes: 10 },
    );
    const exactOut = await mgr.getOutput(exact.id, { waitMs: 3000 });
    expect(exactOut!.stdout).toBe("1234567890");
    expect(exactOut!.stdoutTruncated).toBe(false);
  });

  it("kills running tasks including SIGTERM-ignoring processes via SIGKILL + stream destroy", async () => {
    const dir = makeTmpDir();
    const mgr = makeManager({ forceKillDelayMs: 120, forceSettleDelayMs: 80 });

    const stubborn = mgr.start("trap '' TERM; sleep 30", { cwd: dir, env: process.env });
    expect(mgr.runningCount()).toBe(1);

    const t0 = Date.now();
    const killed = await mgr.kill(stubborn.id);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(killed).toBeDefined();
    expect(killed!.status).toBe("killed");
    expect(killed!.endedAt).toBeTypeOf("number");
    expect(mgr.runningCount()).toBe(0);

    // Unknown task kill returns undefined
    expect(await mgr.kill("bg-missing")).toBeUndefined();
  });

  it("does not overwrite exited status when kill() is called on a finished task", async () => {
    const dir = makeTmpDir();
    const mgr = makeManager();

    const task = mgr.start("echo done", { cwd: dir, env: process.env });
    await mgr.getOutput(task.id, { waitMs: 3000 });

    const afterKill = await mgr.kill(task.id);
    expect(afterKill!.status).toBe("exited");
    expect(afterKill!.exitCode).toBe(0);
  });

  it("killAll() terminates all running tasks cleanly", async () => {
    const dir = makeTmpDir();
    const mgr = makeManager({ forceKillDelayMs: 120 });

    const a = mgr.start("sleep 30", { cwd: dir, env: process.env });
    const b = mgr.start("sleep 30", { cwd: dir, env: process.env });
    expect(mgr.runningCount()).toBe(2);

    await mgr.killAll();
    expect(mgr.runningCount()).toBe(0);
    expect(mgr.get(a.id)?.status).toBe("killed");
    expect(mgr.get(b.id)?.status).toBe("killed");
  });
});
