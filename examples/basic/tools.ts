/**
 * Custom Tools — register and use custom tools with Helm.
 *
 * Run: npx tsx examples/basic/tools.ts
 */

import { AgentLoop, ToolRuntime, ScriptedProvider } from "@helm/runtime";
import { JsonlJournal, RiskLevel } from "@helm/core";
import { readJournal } from "@helm/replay";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

async function main() {
  const toolRuntime = new ToolRuntime();

  // Register a custom calculator tool
  toolRuntime.register({
    name: "calculate",
    description: "Evaluate a simple arithmetic expression",
    riskLevel: RiskLevel.LOW,
    parameters: {
      type: "object",
      properties: {
        expression: { type: "string", description: "Math expression to evaluate" },
      },
      required: ["expression"],
    },
    async execute(args) {
      const expr = String(args.expression ?? "");
      try {
        // Simple eval for demo (don't do this in production!)
        const result = Function(`"use strict"; return (${expr})`)();
        return JSON.stringify({ expression: expr, result });
      } catch {
        return JSON.stringify({ error: `Failed to evaluate: ${expr}` });
      }
    },
  });

  // Register a timestamp tool
  toolRuntime.register({
    name: "now",
    description: "Get the current timestamp",
    riskLevel: RiskLevel.LOW,
    parameters: { type: "object", properties: {} },
    async execute() {
      return JSON.stringify({ timestamp: new Date().toISOString() });
    },
  });

  // Scripted provider: agent calls calculate, then responds
  const provider = new ScriptedProvider([
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "tc1", name: "calculate", args: { expression: "2 + 3 * 4" } },
      ],
    },
    {
      role: "assistant",
      content: "The result of 2 + 3 * 4 is 14.",
    },
  ]);

  const tmpDir = mkdtempSync(join(tmpdir(), "helm-tools-"));
  const journalPath = join(tmpDir, "run.jsonl");
  const journal = new JsonlJournal(journalPath);

  try {
    await journal.open();

    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
    const result = await loop.run("tools-run", "Calculate 2 + 3 * 4");

    const lastMessage = result.messages[result.messages.length - 1];
    console.log("Agent:", lastMessage?.content);

    // Flush and close before reading the journal back with @helm/replay
    await journal.close();

    const { events } = readJournal(journalPath);
    const toolCalls = events.filter((e) => e.type === "tool:call");
    console.log(
      "Tool calls:",
      toolCalls.map((e) => (e.type === "tool:call" ? e.toolName : "")),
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
