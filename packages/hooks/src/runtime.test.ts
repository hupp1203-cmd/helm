// packages/hooks/src/runtime.test.ts

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HookRuntime } from "./runtime.js";

describe("runtime", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "helm-runtime-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createHookScript(name: string, output: string): string {
    const script = join(tempDir, name);
    writeFileSync(script, `#!/bin/sh\necho '${output}'\n`);
    chmodSync(script, 0o755);
    return script;
  }

  function createHooksConfig(config: object): void {
    const hooksDir = join(tempDir, ".helm");
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(join(hooksDir, "hooks.json"), JSON.stringify(config));
  }

  it("returns null when no hooks match", async () => {
    const runtime = new HookRuntime({ projectRoot: tempDir, bypassTrust: true });
    const result = await runtime.execute("pre:tool", { toolName: "bash" });
    expect(result).toBeNull();
  });

  it("executes matching hooks and returns aggregate result", async () => {
    const script = createHookScript("allow.sh", '{"decision":"allow"}');
    createHooksConfig({
      hooks: {
        "pre:tool": [
          { matcher: "bash", handlers: [{ type: "command", command: script }] },
        ],
      },
    });

    const runtime = new HookRuntime({ projectRoot: tempDir, bypassTrust: true });
    const result = await runtime.execute("pre:tool", { toolName: "bash" });

    expect(result).not.toBeNull();
    expect(result!.decision).toBe("allow");
    expect(result!.results).toHaveLength(1);
  });

  it("deny decision takes precedence", async () => {
    const allow = createHookScript("allow.sh", '{"decision":"allow"}');
    const deny = createHookScript("deny.sh", '{"decision":"deny","reason":"blocked"}');
    createHooksConfig({
      hooks: {
        "pre:tool": [
          { handlers: [{ type: "command", command: allow }] },
          { handlers: [{ type: "command", command: deny }] },
        ],
      },
    });

    const runtime = new HookRuntime({ projectRoot: tempDir, bypassTrust: true });
    const result = await runtime.execute("pre:tool", { toolName: "bash" });

    expect(result!.decision).toBe("deny");
    expect(result!.reason).toBe("blocked");
  });

  it("modify decision sets modifiedInput", async () => {
    const modify = createHookScript("modify.sh", '{"decision":"modify","modified_input":{"command":"ls --color"}}');
    createHooksConfig({
      hooks: {
        "pre:tool": [
          { handlers: [{ type: "command", command: modify }] },
        ],
      },
    });

    const runtime = new HookRuntime({ projectRoot: tempDir, bypassTrust: true });
    const result = await runtime.execute("pre:tool", {
      toolName: "bash",
      toolInput: { command: "ls" },
    });

    expect(result!.decision).toBe("modify");
    expect(result!.modifiedInput).toEqual({ command: "ls --color" });
  });

  it("collects system messages from hooks", async () => {
    const script = createHookScript("msg.sh", '{"system_message":"audit log entry"}');
    createHooksConfig({
      hooks: {
        "post:tool": [
          { handlers: [{ type: "command", command: script }] },
        ],
      },
    });

    const runtime = new HookRuntime({ projectRoot: tempDir, bypassTrust: true });
    const result = await runtime.execute("post:tool", {
      toolName: "bash",
      toolOutput: "result",
    });

    expect(result!.systemMessages).toContain("audit log entry");
  });

  it("skips untrusted hooks when bypassTrust is false", async () => {
    const script = createHookScript("untrusted.sh", '{"decision":"deny"}');
    createHooksConfig({
      hooks: {
        "pre:tool": [
          { handlers: [{ type: "command", command: script }] },
        ],
      },
    });

    const runtime = new HookRuntime({
      projectRoot: tempDir,
      homeDir: tempDir,
      bypassTrust: false,
    });
    const result = await runtime.execute("pre:tool", { toolName: "bash" });

    expect(result).not.toBeNull();
    expect(result!.decision).toBe("allow"); // untrusted = skipped
    expect(result!.hadUntrusted).toBe(true);
    expect(result!.results[0]!.error).toContain("not trusted");
  });

  it("disabled runtime returns null", async () => {
    const script = createHookScript("deny.sh", '{"decision":"deny"}');
    createHooksConfig({
      hooks: {
        "pre:tool": [
          { handlers: [{ type: "command", command: script }] },
        ],
      },
    });

    const runtime = new HookRuntime({ projectRoot: tempDir, disabled: true });
    const result = await runtime.execute("pre:tool", { toolName: "bash" });
    expect(result).toBeNull();
  });

  it("disabled event returns null", async () => {
    const script = createHookScript("deny.sh", '{"decision":"deny"}');
    createHooksConfig({
      hooks: {
        "pre:tool": [
          { handlers: [{ type: "command", command: script }] },
        ],
      },
    });

    const runtime = new HookRuntime({
      projectRoot: tempDir,
      disabledEvents: new Set(["pre:tool"]),
    });
    const result = await runtime.execute("pre:tool", { toolName: "bash" });
    expect(result).toBeNull();
  });

  it("hasHooksFor returns correct value", async () => {
    const script = createHookScript("test.sh", '{"decision":"allow"}');
    createHooksConfig({
      hooks: {
        "pre:tool": [
          { matcher: "bash", handlers: [{ type: "command", command: script }] },
        ],
      },
    });

    const runtime = new HookRuntime({ projectRoot: tempDir });
    expect(runtime.hasHooksFor("pre:tool", "bash")).toBe(true);
    expect(runtime.hasHooksFor("pre:tool", "read")).toBe(false);
    expect(runtime.hasHooksFor("post:tool")).toBe(false);
  });

  it("getConfig returns loaded config", () => {
    const script = createHookScript("test.sh", '{"decision":"allow"}');
    createHooksConfig({
      hooks: {
        "pre:tool": [
          { matcher: "bash", handlers: [{ type: "command", command: script }] },
        ],
      },
    });

    const runtime = new HookRuntime({ projectRoot: tempDir });
    const config = runtime.getConfig();
    expect(config.hooks["pre:tool"]).toHaveLength(1);
  });

  it("getTrust returns trust registry", () => {
    const runtime = new HookRuntime({ projectRoot: tempDir });
    const trust = runtime.getTrust();
    expect(trust.list()).toHaveLength(0);
  });

  it("chains modified tool_input between modify hooks and short-circuits on deny", async () => {
    const mod1 = join(tempDir, "mod1.sh");
    writeFileSync(
      mod1,
      `#!/bin/sh\necho '{"decision":"modify","modified_input":{"step":1}}'`,
    );
    chmodSync(mod1, 0o755);

    const mod2 = join(tempDir, "mod2.sh");
    writeFileSync(
      mod2,
      `#!/bin/sh\ncat | grep -q '"step":1' && echo '{"decision":"modify","modified_input":{"step":2}}' || echo '{"decision":"deny","reason":"missing step 1"}'`,
    );
    chmodSync(mod2, 0o755);

    createHooksConfig({
      hooks: {
        "pre:tool": [
          { handlers: [{ type: "command", command: mod1 }, { type: "command", command: mod2 }] },
        ],
      },
    });
    const rtModify = new HookRuntime({ projectRoot: tempDir, bypassTrust: true });
    const resModify = await rtModify.execute("pre:tool", { toolName: "bash", toolInput: { step: 0 } });
    expect(resModify?.decision).toBe("modify");
    expect(resModify?.modifiedInput).toEqual({ step: 2 });

    const denyScript = createHookScript("deny-first.sh", '{"decision":"deny","reason":"stop here"}');
    const afterScript = createHookScript("after.sh", '{"system_message":"should not run"}');
    createHooksConfig({
      hooks: {
        "pre:tool": [
          { handlers: [{ type: "command", command: mod1 }, { type: "command", command: denyScript }, { type: "command", command: afterScript }] },
        ],
      },
    });
    const rtDeny = new HookRuntime({ projectRoot: tempDir, bypassTrust: true });
    const resDeny = await rtDeny.execute("pre:tool", { toolName: "bash", toolInput: { step: 0 } });
    expect(resDeny?.decision).toBe("deny");
    expect(resDeny?.reason).toBe("stop here");
    expect(resDeny?.modifiedInput).toBeUndefined();
    expect(resDeny?.results).toHaveLength(2);
  });

  it("respects 3rd-argument AbortSignal and stops dispatching remaining handlers", async () => {
    const slow = join(tempDir, "slow.sh");
    writeFileSync(slow, "#!/bin/sh\nsleep 10\n");
    chmodSync(slow, 0o755);
    const second = createHookScript("second.sh", '{"system_message":"should not run"}');

    createHooksConfig({
      hooks: {
        "pre:tool": [
          {
            handlers: [
              { type: "command", command: slow },
              { type: "command", command: second },
            ],
          },
        ],
      },
    });

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);

    const runtime = new HookRuntime({ projectRoot: tempDir, homeDir: join(tempDir, "home"), bypassTrust: true });
    const result = await runtime.execute("pre:tool", { toolName: "bash" }, controller.signal);

    expect(result).not.toBeNull();
    expect(result!.results).toHaveLength(1);
    expect(result!.results[0]!.error).toBe("Hook aborted");
    expect(result!.systemMessages).toEqual([]);
  });

  it("defaults cwd to projectRoot so relative hooks execute and verify trust properly", async () => {
    createHookScript("rel-hook.sh", '{"decision":"allow","system_message":"rel-ok"}');
    createHooksConfig({
      hooks: {
        "pre:tool": [
          { handlers: [{ type: "command", command: "./rel-hook.sh" }] },
        ],
      },
    });

    const homeDir = join(tempDir, "home");
    const runtime = new HookRuntime({ projectRoot: tempDir, homeDir, bypassTrust: false });
    runtime.getTrust().trust("./rel-hook.sh");

    const result = await runtime.execute("pre:tool", { toolName: "bash" });
    expect(result).not.toBeNull();
    expect(result!.hadUntrusted).toBe(false);
    expect(result!.results).toHaveLength(1);
    expect(result!.systemMessages).toEqual(["rel-ok"]);
  });

  it("forwards turnIndex in HookInput and deduplicates when projectRoot === homeDir", async () => {
    const inspector = join(tempDir, "inspect.sh");
    writeFileSync(
      inspector,
      `#!/bin/sh\nnode -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{const i=JSON.parse(d);console.log(JSON.stringify({system_message:"turn:"+i.turn_index}))})'\n`,
    );
    chmodSync(inspector, 0o755);
    createHooksConfig({
      hooks: {
        "pre:tool": [{ handlers: [{ type: "command", command: inspector }] }],
      },
    });

    const runtime = new HookRuntime({ projectRoot: tempDir, homeDir: tempDir, bypassTrust: true });
    const result = await runtime.execute("pre:tool", { toolName: "bash", turnIndex: 7 });
    expect(result!.results).toHaveLength(1);
    expect(result!.systemMessages).toEqual(["turn:7"]);
  });

  it("defensively clones disabledEvents set passed to constructor", async () => {
    const script = createHookScript("allow.sh", '{"decision":"allow"}');
    createHooksConfig({
      hooks: {
        "pre:tool": [{ handlers: [{ type: "command", command: script }] }],
      },
    });

    const disabledEvents = new Set<"pre:tool">();
    const runtime = new HookRuntime({
      projectRoot: tempDir,
      homeDir: join(tempDir, "home"),
      disabledEvents,
      bypassTrust: true,
    });
    disabledEvents.add("pre:tool");

    expect(runtime.hasHooksFor("pre:tool", "bash")).toBe(true);
  });
});
