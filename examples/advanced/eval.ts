/**
 * Eval — test agent behavior using @helm/eval's EvalRunner and EvalCase suite.
 *
 * Run: npx tsx examples/advanced/eval.ts
 */

import { RiskLevel } from "@helm/core";
import { EvalRunner, type EvalCase } from "@helm/eval";

const cases: EvalCase[] = [
  {
    name: "greeting",
    description: "Responds politely to a greeting with no errors",
    userMessage: "Hello",
    script: [{ role: "assistant", content: "Hello there! How can I help?" }],
    assertions: [
      { type: "final:answer", contains: "Hello" },
      { type: "no:error" },
    ],
  },
  {
    name: "tool-call-order",
    description: "Calls lookup tool with matching args before giving final answer",
    userMessage: "Check status of service api",
    tools: [
      {
        name: "lookup",
        description: "Look up service status",
        riskLevel: RiskLevel.LOW,
        parameters: {
          type: "object",
          properties: { service: { type: "string" } },
          required: ["service"],
        },
        async execute(args) {
          return JSON.stringify({ service: args.service, status: "healthy" });
        },
      },
    ],
    script: [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc1", name: "lookup", args: { service: "api" } }],
      },
      {
        role: "assistant",
        content: "The api service is healthy.",
      },
    ],
    assertions: [
      { type: "tool:called", toolName: "lookup", args: { service: "api" } },
      { type: "event:order", eventTypes: ["run:start", "tool:call", "tool:result", "run:end"] },
      { type: "final:answer", contains: "healthy" },
      { type: "no:error" },
    ],
  },
];

async function main() {
  const runner = new EvalRunner();
  const suiteResult = await runner.runSuite(cases);

  console.log(suiteResult.summary);
  if (suiteResult.failedCases > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
