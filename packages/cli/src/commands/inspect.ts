import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { EvalCase } from "@helm/eval";
import {
  VALID_PROVIDER_KINDS,
  VALID_REASONING_EFFORTS,
  isPlainObject,
  isProviderKind,
  isReasoningEffort,
  loadJson,
  parseNonNegativeIntFlag,
  parsePositiveIntFlag,
} from "../cli-config.js";
import { buildProvider } from "../provider-factory.js";
import type { ReasoningEffort, ReplProviderKind } from "../repl-types.js";

function writeOutputFile(outputPath: string, content: string): void {
  const fullPath = resolve(outputPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content.endsWith("\n") ? content : content + "\n", "utf-8");
}

async function runReplayCompare(args: string[]): Promise<void> {
  const usage =
    "Usage: helm replay compare <baseline.jsonl> <candidate.jsonl> [--json] [--output=<path>]";
  const files: string[] = [];
  let asJson = false;
  let outputPath: string | undefined;

  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      console.log(usage);
      return;
    } else if (arg === "--json") {
      asJson = true;
    } else if (arg.startsWith("--output=")) {
      const p = arg.slice("--output=".length).trim();
      if (!p) {
        console.error("Invalid --output: path cannot be empty.");
        process.exit(1);
      }
      outputPath = p;
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag for replay compare: ${arg}`);
      process.exit(1);
    } else {
      files.push(arg);
    }
  }

  if (files.length !== 2) {
    console.error(usage);
    process.exit(1);
  }

  const [baselineFile, candidateFile] = files as [string, string];
  const { readJournal, compareRuns, formatComparisonMarkdown } = await import("@helm/replay");

  const baseRead = readJournal(resolve(baselineFile));
  const candRead = readJournal(resolve(candidateFile));

  for (const w of baseRead.warnings) {
    console.error(`[warn:baseline] line ${w.line}: ${w.message}`);
  }
  for (const w of candRead.warnings) {
    console.error(`[warn:candidate] line ${w.line}: ${w.message}`);
  }

  const comparison = compareRuns(baseRead.events, candRead.events);
  const output = asJson
    ? JSON.stringify(comparison, null, 2)
    : formatComparisonMarkdown(comparison, {
        baseline: basename(baselineFile),
        candidate: basename(candidateFile),
      });

  if (outputPath) {
    writeOutputFile(outputPath, output);
    console.error(`Wrote comparison report to ${resolve(outputPath)}`);
  } else {
    console.log(output);
  }
}

export async function runReplayCommand(args: string[]): Promise<void> {
  if (args[0] === "compare") {
    await runReplayCompare(args.slice(1));
    return;
  }

  let journalFile: string | undefined;
  let showStats = false;
  let showTimeline = false;
  let asJson = false;
  let exportFormat: "md" | "html" | undefined;
  let outputPath: string | undefined;
  let filterType: string | undefined;
  let filterRunId: string | undefined;
  let filterTool: string | undefined;
  let errorsOnly = false;

  const usage =
    "Usage: helm replay <journal.jsonl> [--stats] [--timeline] [--json] [--export=md|html] [--output=<path>] [--filter=<type>] [--filter-tool=<name>] [--errors-only] [--run-id=<id>]\n" +
    "       helm replay compare <baseline.jsonl> <candidate.jsonl> [--json] [--output=<path>]";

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
    } else if (arg === "--errors-only") {
      errorsOnly = true;
    } else if (arg.startsWith("--filter-tool=")) {
      const t = arg.slice("--filter-tool=".length).trim();
      if (!t) {
        console.error("Invalid --filter-tool: tool name cannot be empty.");
        process.exit(1);
      }
      filterTool = t;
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
  const parsedTypes = filterType
    ? filterType.split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;
  const filtered = filterEvents(events, {
    types: parsedTypes,
    runId: filterRunId,
  });

  const timelineOpts =
    filterTool || errorsOnly || filterRunId
      ? {
          ...(filterTool ? { toolName: filterTool } : {}),
          ...(errorsOnly ? { errorsOnly: true } : {}),
          ...(filterRunId ? { runId: filterRunId } : {}),
        }
      : undefined;
  const timelineSource = parsedTypes ? filterEvents(events, { types: parsedTypes }) : events;
  const effectiveTimeline = showTimeline || Boolean(filterTool) || errorsOnly;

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
    const jsonOut = effectiveTimeline
      ? { timeline: formatTimeline(timelineSource, timelineOpts), stats, warnings }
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

  if (effectiveTimeline) {
    const tl = formatTimeline(timelineSource, timelineOpts);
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
  let retries: number | undefined;
  let providerKind: ReplProviderKind | undefined;
  let baseUrl: string | undefined;
  let model: string | undefined;
  let apiKey: string | undefined;
  let maxTokens: number | undefined;
  let promptCaching: boolean | undefined;
  let reasoningEffort: ReasoningEffort | undefined;
  let stream: boolean | undefined;

  const usage =
    "Usage: helm eval <suite.json> [--json] [--markdown] [--output=<path>] [--concurrency=<n>] [--retries=<n>] [--provider=<kind>] [--base-url=<url>] [--model=<name>] [--api-key=<key>] [--max-tokens=<n>] [--prompt-cache]";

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
    } else if (arg.startsWith("--retries=")) {
      retries = parseNonNegativeIntFlag("--retries", arg.slice("--retries=".length));
    } else if (arg.startsWith("--provider=")) {
      const p = arg.slice("--provider=".length);
      if (!isProviderKind(p)) {
        console.error(
          `Invalid --provider: ${p}. Must be one of: ${VALID_PROVIDER_KINDS.join(", ")}.`,
        );
        process.exit(1);
      }
      providerKind = p;
    } else if (arg.startsWith("--base-url=")) {
      const val = arg.slice("--base-url=".length).trim();
      if (!val) {
        console.error("Invalid --base-url: value cannot be empty.");
        process.exit(1);
      }
      baseUrl = val;
    } else if (arg.startsWith("--model=")) {
      model = arg.slice("--model=".length);
    } else if (arg.startsWith("--api-key=")) {
      apiKey = arg.slice("--api-key=".length);
    } else if (arg.startsWith("--max-tokens=")) {
      maxTokens = parsePositiveIntFlag("--max-tokens", arg.slice("--max-tokens=".length));
    } else if (arg === "--prompt-cache") {
      promptCaching = true;
    } else if (arg === "--no-prompt-cache") {
      promptCaching = false;
    } else if (arg.startsWith("--reasoning-effort=")) {
      const effort = arg.slice("--reasoning-effort=".length).trim();
      if (!isReasoningEffort(effort)) {
        console.error(
          `Invalid --reasoning-effort: ${effort}. Must be one of: ${VALID_REASONING_EFFORTS.join(", ")}.`,
        );
        process.exit(1);
      }
      reasoningEffort = effort;
    } else if (arg === "--no-stream") {
      stream = false;
    } else if (arg === "--stream") {
      stream = true;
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

  let defaultProvider: Awaited<ReturnType<typeof buildProvider>>["provider"] | undefined;
  let providerFactory: ((evalCase: EvalCase) => Awaited<ReturnType<typeof buildProvider>>["provider"]) | undefined;

  if (providerKind && providerKind !== "scripted") {
    const built = await buildProvider({
      providerKind,
      model,
      apiKey,
      baseUrl,
      maxTokens,
      promptCaching,
      reasoningEffort,
      stream,
      allowModuleFallback: false,
    });
    defaultProvider = built.provider;
    if ((concurrency && concurrency > 1) || (retries !== undefined && retries > 0)) {
      const mod = await import("@helm/provider-deepseek");
      const presetKind = providerKind;
      providerFactory = () =>
        mod.createProviderFromPreset(presetKind, {
          apiKey,
          model,
          baseURL: baseUrl,
          maxTokens,
          ...(promptCaching !== undefined ? { promptCaching } : {}),
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          ...(stream !== undefined ? { stream } : {}),
        });
    }
  }

  const { EvalRunner, formatEvalMarkdown } = await import("@helm/eval");
  const runner = new EvalRunner();
  const suiteOpts = {
    ...(concurrency ? { concurrency } : {}),
    ...(retries !== undefined ? { retries } : {}),
    ...(defaultProvider ? { defaultProvider } : {}),
    ...(providerFactory ? { providerFactory } : {}),
  };
  const result = await runner.runSuite(
    cases,
    Object.keys(suiteOpts).length > 0 ? suiteOpts : undefined,
  );

  let terminalText = result.summary;
  if (!asJson && !asMarkdown) {
    const metaParts: string[] = [];
    if (result.p50DurationMs !== undefined || result.p95DurationMs !== undefined) {
      const p50 = result.p50DurationMs !== undefined ? `${Math.round(result.p50DurationMs)}ms` : "n/a";
      const p95 = result.p95DurationMs !== undefined ? `${Math.round(result.p95DurationMs)}ms` : "n/a";
      metaParts.push(`p50=${p50}, p95=${p95}`);
    }
    if (result.totalCostUsd !== undefined && result.totalCostUsd > 0) {
      metaParts.push(`cost=$${result.totalCostUsd.toFixed(6)}`);
    }
    if (metaParts.length > 0) {
      terminalText = `${terminalText}\nLatency/Cost: ${metaParts.join(" · ")}`;
    }
  }

  const output = asJson
    ? JSON.stringify(result, null, 2)
    : asMarkdown
      ? formatEvalMarkdown(result)
      : terminalText;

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
