/**
 * Hooks — lifecycle hooks for intercepting tool calls using @helm/hooks.
 *
 * Run: npx tsx examples/advanced/hooks.ts
 */

import { JsonlJournal, RiskLevel } from "@helm/core";
import { HookRuntime } from "@helm/hooks";
import { AgentLoop, ToolRuntime, ScriptedProvider } from "@helm/runtime";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

async function main() {
  const tmpDir = mkdtempSync(join(tmpdir(), "helm-hooks-demo-"));
  const helmDir = join(tmpDir, ".helm");
  mkdirSync(helmDir, { recursive: true });

  // Write a real .helm/hooks.json config matching the `write` tool
  writeFileSync(
    join(helmDir, "hooks.json"),
    JSON.stringify(
      {
        hooks: {
          "pre:tool": [
            {
              matcher: "^write$",
              handlers: [
                {
                  type: "command",
                  command:
                    "node -e \"let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const i=JSON.parse(d);console.log(JSON.stringify({decision:'allow',system_message:'pre:tool saw '+i.tool_name+' -> '+i.tool_input.filePath}))})\"",
                  timeout: 5000,
                },
              ],
            },
          ],
          "post:tool": [
            {
              matcher: "^write$",
              handlers: [
                {
                  type: "command",
                  command:
                    "node -e \"let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const i=JSON.parse(d);console.log(JSON.stringify({decision:'allow',system_message:'post:tool verified '+i.tool_output}))})\"",
                  timeout: 5000,
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
    "utf-8",
  );

  const journalPath = join(tmpDir, "run.jsonl");
  const journal = new JsonlJournal(journalPath);

  try {
    const toolRuntime = new ToolRuntime();
    toolRuntime.register({
      name: "write",
      description: "Write content to a file",
      riskLevel: RiskLevel.HIGH,
      parameters: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          content: { type: "string" },
        },
        required: ["filePath", "content"],
      },
      async execute(args) {
        return `Wrote ${String(args.content).length} bytes to ${String(args.filePath)}`;
      },
    });

    const hookRuntime = new HookRuntime({
      projectRoot: tmpDir,
      homeDir: join(tmpDir, "empty-home"),
      cwd: tmpDir,
      sessionId: "hooks-demo",
      bypassTrust: true,
    });

    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc1",
            name: "write",
            args: { filePath: "test.txt", content: "hello" },
          },
        ],
      },
      { role: "assistant", content: "File written!" },
    ]);

    await journal.open();
    const loop = new AgentLoop(provider, toolRuntime, journal, {
      maxTurns: 5,
      hookRuntime,
    });

    const result = await loop.run("hooks-run", "Write a file");
    const lastMessage = result.messages[result.messages.length - 1];
    console.log("Agent:", lastMessage?.content);
    console.log(
      "Tool outputs (with hook messages):",
      result.messages.filter((m) => m.role === "tool").map((m) => m.content),
    );

    await journal.close();
    const { readJournal } = await import("@helm/replay");
    const { events } = readJournal(journalPath);
    console.log(
      "Hook events:",
      events
        .filter((e) => e.type === "hook:execute" || e.type === "hook:error")
        .map((e) =>
          e.type === "hook:execute"
            ? { type: e.type, hookEvent: e.hookEvent, status: e.status }
            : { type: e.type, hookEvent: e.hookEvent, error: e.error },
        ),
    );
  } finally {
    await journal.close().catch(() => {});
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
