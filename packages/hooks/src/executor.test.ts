// packages/hooks/src/executor.test.ts

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { executeHandler, buildHookEnv } from "./executor.js";
import type { HookInput } from "./types.js";

const TEST_INPUT: HookInput = {
  event: "pre:tool",
  session_id: "test-session",
  tool_name: "bash",
  tool_input: { command: "echo hello" },
  cwd: "/tmp",
  timestamp: "2026-01-01T00:00:00Z",
};

describe("executor", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "helm-executor-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("executes a simple command and parses JSON output", async () => {
    const script = join(tempDir, "hook.sh");
    writeFileSync(script, `#!/bin/sh
echo '{"decision":"allow","reason":"ok"}'
`);
    chmodSync(script, 0o755);

    const result = await executeHandler(
      { type: "command", command: script },
      TEST_INPUT,
    );

    expect(result.decision).toBe("allow");
    expect(result.reason).toBe("ok");
    expect(result.error).toBeUndefined();
  });

  it("executes deny decision", async () => {
    const script = join(tempDir, "deny.sh");
    writeFileSync(script, `#!/bin/sh
echo '{"decision":"deny","reason":"blocked"}'
`);
    chmodSync(script, 0o755);

    const result = await executeHandler(
      { type: "command", command: script },
      TEST_INPUT,
    );

    expect(result.decision).toBe("deny");
    expect(result.reason).toBe("blocked");
  });

  it("executes modify decision", async () => {
    const script = join(tempDir, "modify.sh");
    writeFileSync(script, `#!/bin/sh
echo '{"decision":"modify","modified_input":{"command":"ls -la --color=auto"}}'
`);
    chmodSync(script, 0o755);

    const result = await executeHandler(
      { type: "command", command: script },
      TEST_INPUT,
    );

    expect(result.decision).toBe("modify");
    expect(result.modifiedInput).toEqual({ command: "ls -la --color=auto" });
  });

  it("handles timeout", { timeout: 10000 }, async () => {
    const script = join(tempDir, "slow.sh");
    writeFileSync(script, `#!/bin/sh
sleep 10
`);
    chmodSync(script, 0o755);

    const result = await executeHandler(
      { type: "command", command: script, timeout: 200 },
      TEST_INPUT,
    );

    expect(result.timedOut).toBe(true);
    expect(result.error).toContain("timed out");
  });

  it("kills child process group on timeout even when SIGTERM is trapped", { timeout: 10000 }, async () => {
    const pidFile = join(tempDir, "child.pid");
    const script = join(tempDir, "trap-term.sh");
    writeFileSync(script, `#!/bin/sh
trap '' TERM
sleep 30 &
echo $! > "${pidFile}"
wait
`);
    chmodSync(script, 0o755);

    const result = await executeHandler(
      { type: "command", command: script, timeout: 150 },
      TEST_INPUT,
    );

    expect(result.timedOut).toBe(true);
    if (existsSync(pidFile)) {
      const pidRaw = readFileSync(pidFile, "utf-8").trim();
      if (pidRaw) {
        const childPid = Number.parseInt(pidRaw, 10);
        expect(Number.isFinite(childPid)).toBe(true);
        // Poll briefly so PID 1 can reap the killed zombie grandchild under parallel test load
        const deadline = Date.now() + 1000;
        let alive = true;
        while (Date.now() < deadline) {
          try {
            process.kill(childPid, 0);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ESRCH") {
              alive = false;
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(alive).toBe(false);
      }
    }
  });

  it("handles AbortSignal before and during execution", { timeout: 10000 }, async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const res1 = await executeHandler(
      { type: "command", command: "echo hi" },
      TEST_INPUT,
      preAborted.signal,
    );
    expect(res1.decision).toBe("allow");
    expect(res1.error).toContain("aborted before execution");

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const res2 = await executeHandler(
      { type: "command", command: "sleep 10" },
      TEST_INPUT,
      controller.signal,
    );
    expect(res2.decision).toBe("allow");
    expect(res2.timedOut).toBeUndefined();
    expect(res2.error).toBe("Hook aborted");
  });

  it("handles non-zero exit code without structured JSON", async () => {
    const script = join(tempDir, "fail.sh");
    writeFileSync(script, `#!/bin/sh
echo "stack trace line"
exit 1
`);
    chmodSync(script, 0o755);

    const result = await executeHandler(
      { type: "command", command: script },
      TEST_INPUT,
    );

    expect(result.decision).toBe("allow"); // default on error
    expect(result.systemMessage).toBeUndefined();
    expect(result.error).toBe("Hook exited with code 1");
  });

  it("honors structured JSON deny decision even on non-zero exit code", async () => {
    const script = join(tempDir, "deny-exit2.sh");
    writeFileSync(script, `#!/bin/sh
echo '{"decision":"deny","reason":"policy violation","system_message":"denied note"}'
exit 2
`);
    chmodSync(script, 0o755);

    const result = await executeHandler(
      { type: "command", command: script },
      TEST_INPUT,
    );

    expect(result.decision).toBe("deny");
    expect(result.reason).toBe("policy violation");
    expect(result.systemMessage).toBe("denied note");
    expect(result.error).toContain("exited with code 2");
  });

  it("uses stderr as deny reason fallback when non-zero JSON deny omits reason", async () => {
    const script = join(tempDir, "deny-stderr.sh");
    writeFileSync(script, `#!/bin/sh
echo '{"decision":"deny"}'
echo "blocked by stderr policy" >&2
exit 2
`);
    chmodSync(script, 0o755);

    const result = await executeHandler(
      { type: "command", command: script },
      TEST_INPUT,
    );

    expect(result.decision).toBe("deny");
    expect(result.reason).toBe("blocked by stderr policy");
    expect(result.error).toContain("exited with code 2: blocked by stderr policy");
  });

  it("ignores unrelated JSON object on non-zero exit code", async () => {
    const script = join(tempDir, "unrelated-json.sh");
    writeFileSync(script, `#!/bin/sh
echo '{"unrelated":true}'
exit 1
`);
    chmodSync(script, 0o755);

    const result = await executeHandler(
      { type: "command", command: script },
      TEST_INPUT,
    );

    expect(result.decision).toBe("allow");
    expect(result.systemMessage).toBeUndefined();
    expect(result.error).toBe("Hook exited with code 1");
  });

  it("parses trailing multi-line pretty-printed JSON and UTF-8 BOM stdout", async () => {
    const script = join(tempDir, "multiline.sh");
    writeFileSync(script, `#!/bin/sh
printf '\\357\\273\\277debug log line\\n{\\n  "decision": "deny",\\n  "reason": "pretty json"\\n}\\n\\n'
`);
    chmodSync(script, 0o755);

    const result = await executeHandler(
      { type: "command", command: script },
      TEST_INPUT,
    );

    expect(result.decision).toBe("deny");
    expect(result.reason).toBe("pretty json");
  });

  it("handles non-JSON and primitive JSON stdout as system_message on exit 0", async () => {
    const script = join(tempDir, "text.sh");
    writeFileSync(script, `#!/bin/sh
echo "This is a plain text message"
`);
    chmodSync(script, 0o755);

    const result = await executeHandler(
      { type: "command", command: script },
      TEST_INPUT,
    );

    expect(result.decision).toBe("allow");
    expect(result.systemMessage).toBe("This is a plain text message");

    const numResult = await executeHandler(
      { type: "command", command: "echo 42" },
      TEST_INPUT,
    );
    expect(numResult.decision).toBe("allow");
    expect(numResult.systemMessage).toBe("42");

    const emptyObjResult = await executeHandler(
      { type: "command", command: "echo '{}'" },
      TEST_INPUT,
    );
    expect(emptyObjResult.decision).toBe("allow");
    expect(emptyObjResult.systemMessage).toBeUndefined();
  });

  it("reports error instead of broken system_message when JSON stdout exceeds 128KB cap", async () => {
    const result = await executeHandler(
      {
        type: "command",
        command: `node -e 'process.stdout.write(JSON.stringify({decision:"deny",reason:"x".repeat(200000)}))'`,
      },
      TEST_INPUT,
    );

    expect(result.decision).toBe("allow");
    expect(result.systemMessage).toBeUndefined();
    expect(result.error).toContain("exceeded");
  });

  it("strips secret env vars and exposes sanitized HELM_* hook context vars", async () => {
    const origSecret = process.env.TEST_HOOK_API_KEY;
    const origToken = process.env.TEST_GITHUB_TOKEN;
    const origCreds = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    const origSafe = process.env.TEST_HOOK_SAFE_VAR;
    const origToolName = process.env.HELM_TOOL_NAME;

    process.env.TEST_HOOK_API_KEY = "sk-top-secret";
    process.env.TEST_GITHUB_TOKEN = "ghp_secret";
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "/secret/creds.json";
    process.env.TEST_HOOK_SAFE_VAR = "visible-value";
    process.env.HELM_TOOL_NAME = "stale-outer-tool";

    try {
      const env = buildHookEnv(TEST_INPUT, "/workspace");
      expect(env.TEST_HOOK_API_KEY).toBeUndefined();
      expect(env.TEST_GITHUB_TOKEN).toBeUndefined();
      expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
      expect(env.TEST_HOOK_SAFE_VAR).toBe("visible-value");
      expect(env.HELM_HOOK_EVENT).toBe("pre:tool");
      expect(env.HELM_SESSION_ID).toBe("test-session");
      expect(env.HELM_CWD).toBe("/workspace");
      expect(env.HELM_TOOL_NAME).toBe("bash");

      // Non-tool event must not inherit stale HELM_TOOL_NAME
      const nonToolEnv = buildHookEnv({ ...TEST_INPUT, tool_name: undefined }, "/workspace");
      expect(nonToolEnv.HELM_TOOL_NAME).toBeUndefined();

      // Verify subprocess actually sees filtered env and does not mutate process.env
      const result = await executeHandler(
        {
          type: "command",
          command: `node -e 'console.log(JSON.stringify({system_message: [process.env.TEST_HOOK_API_KEY||"", process.env.TEST_HOOK_SAFE_VAR||"", process.env.HELM_HOOK_EVENT||"", process.env.HELM_TOOL_NAME||""].join("|")}))'`,
        },
        TEST_INPUT,
      );
      expect(result.systemMessage).toBe("|visible-value|pre:tool|bash");
      expect(process.env.TEST_HOOK_API_KEY).toBe("sk-top-secret");
    } finally {
      if (origSecret === undefined) delete process.env.TEST_HOOK_API_KEY; else process.env.TEST_HOOK_API_KEY = origSecret;
      if (origToken === undefined) delete process.env.TEST_GITHUB_TOKEN; else process.env.TEST_GITHUB_TOKEN = origToken;
      if (origCreds === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS; else process.env.GOOGLE_APPLICATION_CREDENTIALS = origCreds;
      if (origSafe === undefined) delete process.env.TEST_HOOK_SAFE_VAR; else process.env.TEST_HOOK_SAFE_VAR = origSafe;
      if (origToolName === undefined) delete process.env.HELM_TOOL_NAME; else process.env.HELM_TOOL_NAME = origToolName;
    }
  });

  it("caps huge timeout values to prevent Node 32-bit setTimeout overflow", async () => {
    const result = await executeHandler(
      { type: "command", command: `echo '{"decision":"allow"}'`, timeout: 1e15 },
      TEST_INPUT,
    );
    expect(result.timedOut).toBeUndefined();
    expect(result.decision).toBe("allow");
    expect(result.error).toBeUndefined();
  });

  it("handles empty command gracefully without spawning", async () => {
    const result = await executeHandler({ type: "command", command: "   " }, TEST_INPUT);
    expect(result.decision).toBe("allow");
    expect(result.error).toContain("empty");
  });

  it("handles empty stdout", async () => {
    const script = join(tempDir, "empty.sh");
    writeFileSync(script, `#!/bin/sh
`);
    chmodSync(script, 0o755);

    const result = await executeHandler(
      { type: "command", command: script },
      TEST_INPUT,
    );

    expect(result.decision).toBe("allow");
  });

  it("handles nonexistent command gracefully", async () => {
    const result = await executeHandler(
      { type: "command", command: "/nonexistent/command" },
      TEST_INPUT,
    );

    expect(result.decision).toBe("allow");
    expect(result.error).toBeDefined();
  });

  it("sends correct JSON to stdin including circular/BigInt payloads", async () => {
    const circular: Record<string, unknown> = { count: BigInt(42) };
    circular.self = circular;

    const result = await executeHandler(
      {
        type: "command",
        command: `node -e 'let d=""; process.stdin.on("data",c=>d+=c); process.stdin.on("end",()=>{const o=JSON.parse(d); console.log(JSON.stringify({system_message: o.event+":"+o.tool_input.count+":"+o.tool_input.self}))})'`,
      },
      { ...TEST_INPUT, tool_input: circular },
    );

    expect(result.systemMessage).toBe("pre:tool:42:[Circular]");
  });

  it("records duration", async () => {
    const script = join(tempDir, "quick.sh");
    writeFileSync(script, `#!/bin/sh
echo '{"decision":"allow"}'
`);
    chmodSync(script, 0o755);

    const result = await executeHandler(
      { type: "command", command: script },
      TEST_INPUT,
    );

    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.durationMs).toBeLessThan(5000);
  });
});
