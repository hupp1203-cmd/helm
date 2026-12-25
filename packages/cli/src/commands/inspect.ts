import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { EvalCase } from "@helm/eval";
import { isPlainObject, loadJson, parsePositiveIntFlag } from "../cli-config.js";

function writeOutputFile(outputPath: string, content: string): void {
  const fullPath = resolve(outputPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content.endsWith("\n") ? content : content + "\n", "utf-8");
}

export async function runReplayCommand(args: string[]): Promise<void> {
  let journalFile: string | undefined;
  let showStats = false;
  let showTimeline = false;
  let asJson = false;
  let exportFormat: "md" | "html" | undefined;
  let outputPath: string | undefined;
  let filterType: string | undefined;
  let filterRunId: string | undefined;

  const usage =
    "Usage: helm replay <journal.jsonl> [--stats] [--timeline] [--json] [--export=md|html] [--output=<path>] [--filter=<type>] [--run-id=<id>]";

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      console.log(usage);
      return;
    } else if (arg === "--stats") {
      showStats = true;
    } else if (arg === "--timeline") {
      showTimeline = true;
    } else if (arg === "--json") {
      asJson = true;
    } else if (arg.startsWith("--export=")) {
      const fmt = arg.slice("--export=".length).trim().toLowerCase();
      if (fmt !== "md" && fmt !== "html") {
        console.error(`Invalid --export format: ${fmt}. Must be md or html.`);
        process.exit(1);
      }
      exportFormat = fmt;
    } else if (arg.startsWith("--output=")) {
      const p = arg.slice("--output=".length).trim();
      if (!p) {
        console.error("Invalid --output: path cannot be empty.");
        process.exit(1);
      }
      outputPath = p;
    } else if (arg.startsWith("--filter=")) {
      filterType = arg.slice("--filter=".length);
    } else if (arg.startsWith("--run-id=")) {
      filterRunId = arg.slice("--run-id=".length);
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag for replay: ${arg}`);
      process.exit(1);
    } else if (!journalFile) {
      journalFile = arg;
    } else {
      console.error(`Unexpected argument for replay: ${arg}`);
      process.exit(1);
    }
  }

  if (!journalFile) {
    console.error(usage);
    process.exit(1);
  }

  const {
    readJournal,
    computeStats,
    filterEvents,
    formatTimeline,
    formatMarkdownReport,
    formatHtmlReport,
  } = await import("@helm/replay");

  const { events, warnings } = readJournal(resolve(journalFile));
  const filtered = filterEvents(events, {
    types: filterType ? filterType.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    runId: filterRunId,
  });

  if (exportFormat) {
    for (const w of warnings) {
      console.error(`[warn] line ${w.line}: ${w.message}`);
    }
    const report =
      exportFormat === "html"
        ? formatHtmlReport(filtered)
        : formatMarkdownReport(filtered);
    if (outputPath) {
      writeOutputFile(outputPath, report);
      console.error(`Wrote ${exportFormat} report to ${resolve(outputPath)}`);
    } else {
      console.log(report);
    }
    return;
  }

  const stats = computeStats(filtered);
  if (asJson) {
    const jsonOut = showTimeline
      ? { timeline: formatTimeline(filtered), stats, warnings }
      : showStats
        ? { stats, warnings }
        : { events: filtered, stats, warnings };
    const text = JSON.stringify(jsonOut, null, 2);
    if (outputPath) {
      writeOutputFile(outputPath, text);
      console.error(`Wrote JSON output to ${resolve(outputPath)}`);
    } else {
      console.log(text);
    }
    return;
  }

  for (const w of warnings) {
    console.error(`[warn] line ${w.line}: ${w.message}`);
  }

  if (showTimeline) {
    const tl = formatTimeline(filtered);
    if (outputPath) {
      writeOutputFile(outputPath, tl);
      console.error(`Wrote timeline to ${resolve(outputPath)}`);
    } else {
      console.log(tl);
    }
    return;
  }

  if (showStats) {
    console.log(`Events:   ${filtered.length}`);
    console.log(`Turns:    ${stats.turnCount}`);
    console.log(`Errors:   ${stats.errorCount}`);
    console.log(`Retries:  ${stats.retryAttemptCount}${stats.retryExhausted ? " (exhausted)" : ""}`);
    if (stats.durationMs !== null) console.log(`Duration: ${stats.durationMs}ms`);
    if (stats.exitCode !== null) console.log(`ExitCode: ${stats.exitCode}`);
    if (stats.cancelled) console.log(`Cancelled: ${stats.cancelledReason ?? "yes"}`);
    if (stats.subagentCount) console.log(`Subagents: ${stats.subagentCount}`);
    if (stats.totalInputTokens !== undefined || stats.totalOutputTokens !== undefined) {
      const tokenParts = [`in=${stats.totalInputTokens ?? 0}`];
      if (stats.totalCachedTokens !== undefined && stats.totalCachedTokens > 0) {
        tokenParts.push(`cached=${stats.totalCachedTokens}`);
      }
      tokenParts.push(`out=${stats.totalOutputTokens ?? 0}`);
      if (stats.totalReasoningTokens !== undefined && stats.totalReasoningTokens > 0) {
        tokenParts.push(`reason=${stats.totalReasoningTokens}`);
      }
      if (stats.totalCostUsd !== undefined) {
        tokenParts.push(`cost=$${stats.totalCostUsd.toFixed(6)}`);
      }
      console.log(`Tokens:   ${tokenParts.join(" ")}`);
    }
    const toolEntries = Object.entries(stats.toolCallCounts);
    if (toolEntries.length > 0) {
      console.log("Tools:    " + toolEntries.map(([name, count]) => `${name}=${count}`).join(", "));
    }
    return;
  }

  for (const ev of filtered) {
    const ts = new Date(ev.timestamp).toISOString().slice(11, 23);
    console.log(`[${ts}] ${ev.type} ${JSON.stringify(ev)}`);
  }
  console.log(`\n${filtered.length} event(s) replayed.`);
}

export async function runEvalCommand(args: string[]): Promise<void> {
  let suiteFile: string | undefined;
  let asJson = false;
  let asMarkdown = false;
  let outputPath: string | undefined;
  let concurrency: number | undefined;

  const usage =
    "Usage: helm eval <suite.json> [--json] [--markdown] [--output=<path>] [--concurrency=<n>]";

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      console.log(usage);
      return;
    } else if (arg === "--json") {
      asJson = true;
    } else if (arg === "--markdown") {
      asMarkdown = true;
    } else if (arg.startsWith("--output=")) {
      const p = arg.slice("--output=".length).trim();
      if (!p) {
        console.error("Invalid --output: path cannot be empty.");
        process.exit(1);
      }
      outputPath = p;
    } else if (arg.startsWith("--concurrency=")) {
      concurrency = parsePositiveIntFlag(
        "--concurrency",
        arg.slice("--concurrency=".length),
      );
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag for eval: ${arg}`);
      process.exit(1);
    } else if (!suiteFile) {
      suiteFile = arg;
    } else {
      console.error(`Unexpected argument for eval: ${arg}`);
      process.exit(1);
    }
  }

  if (!suiteFile) {
    console.error(usage);
    process.exit(1);
  }

  const rawSuite = loadJson<unknown>(suiteFile);
  const cases = Array.isArray(rawSuite)
    ? (rawSuite as EvalCase[])
    : isPlainObject(rawSuite) && Array.isArray(rawSuite.cases)
      ? (rawSuite.cases as EvalCase[])
      : null;
  if (!cases) {
    console.error("Invalid eval suite: expected an array of cases or { cases: [...] }.");
    process.exit(1);
  }

  const { EvalRunner, formatEvalMarkdown } = await import("@helm/eval");
  const runner = new EvalRunner();
  const result = await runner.runSuite(cases, concurrency ? { concurrency } : undefined);

  const output = asJson
    ? JSON.stringify(result, null, 2)
    : asMarkdown
      ? formatEvalMarkdown(result)
      : result.summary;

  if (outputPath) {
    writeOutputFile(outputPath, output);
    console.error(`Wrote eval output to ${resolve(outputPath)}`);
  } else {
    console.log(output);
  }

  if (result.failedCases > 0) {
    process.exit(1);
  }
}
