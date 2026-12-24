/**
 * Custom Provider — build your own LLM provider.
 *
 * Run: npx tsx examples/basic/provider.ts
 */

import type { Provider, Message, ToolDef } from "@helm/core";
import { JsonlJournal } from "@helm/core";
import { AgentLoop, ToolRuntime } from "@helm/runtime";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * A simple echo provider that repeats the user's message.
 * Replace this with your actual LLM API call.
 */
class EchoProvider implements Provider {
  private tools: ToolDef[] = [];

  async send(messages: Message[]): Promise<Message> {
    const last = messages[messages.length - 1];
    const userText = typeof last?.content === "string" ? last.content : "";

    return {
      role: "assistant",
      content: `Echo (${this.tools.length} tool(s) available): ${userText}`,
    };
  }

  setTools(tools: ToolDef[]): void {
    this.tools = tools;
  }
}

async function main() {
  const provider = new EchoProvider();
  const toolRuntime = new ToolRuntime();

  const tmpDir = mkdtempSync(join(tmpdir(), "helm-provider-"));
  const journalPath = join(tmpDir, "run.jsonl");
  const journal = new JsonlJournal(journalPath);

  try {
    await journal.open();

    const loop = new AgentLoop(provider, toolRuntime, journal, { maxTurns: 5 });
    const result = await loop.run("provider-run", "Hello from custom provider!");

    const lastMessage = result.messages[result.messages.length - 1];
    console.log("Agent:", lastMessage?.content);
  } finally {
    await journal.close().catch(() => {});
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
