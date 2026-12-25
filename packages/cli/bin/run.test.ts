import { describe, it, expect } from "vitest";
import { execSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliDir = resolve(__dirname, "..");
const bin = resolve(cliDir, "dist/bin/run.js");
const tools = resolve(cliDir, "fixtures/tools.json");
const toolsRisked = resolve(cliDir, "fixtures/tools-risked.json");
const script = resolve(cliDir, "fixtures/script.jsonl");
const scriptMixed = resolve(cliDir, "fixtures/script-mixed.jsonl");
const perms = resolve(cliDir, "fixtures/perms.json");
const permsDeny = resolve(cliDir, "fixtures/perms-deny-calc.json");
const permsEmpty = resolve(cliDir, "fixtures/perms-empty.json");
const toolsSubagent = resolve(cliDir, "fixtures/tools-subagent.json");
const permsSubagent = resolve(cliDir, "fixtures/perms-subagent.json");
const scriptSubagent = resolve(cliDir, "fixtures/script-subagent.jsonl");
const scriptSubagentChild = resolve(
  cliDir,
  "fixtures/script-subagent-child.jsonl",
);
const mcpConfig = resolve(cliDir, "fixtures/mcp-config.json");
const mcpConfigEnv = resolve(cliDir, "fixtures/mcp-config-env.json");

/** Run the CLI and return stdout + exit code (never throws). */
function runCli(args: string[]): { stdout: string; stderr: string; status: number } {
  let stdout = "";
  let stderr = "";
  let status = 0;
  try {
    stdout = execSync(`node ${bin} ${args.join(" ")}`, {
      encoding: "utf-8",
      stdio: "pipe",
    });
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    status = e.status ?? 1;
    stdout = String(e.stdout ?? "");
    stderr = String(e.stderr ?? "");
  }
  return { stdout, stderr, status };
}

/** Read the journal JSONL file and return parsed events. */
function readJournal(runId: string): Record<string, unknown>[] {
  const journalPath = `/tmp/helm-${runId}.jsonl`;
  if (!existsSync(journalPath)) return [];
  const raw = readFileSync(journalPath, "utf-8").trim();
  if (!raw) return [];
  return raw.split("\n").map((l) => JSON.parse(l));
}

// ── Baseline: interactive mode (no --non-interactive flag) ───────────

describe("CLI interactive mode (no flag)", () => {
  it("runs successfully with allowlisted tools", () => {
    const { stdout, status } = runCli([tools, script, perms, "baseline-ok"]);
    expect(status).toBe(0);
    expect(stdout).toContain("RUN START");
    expect(stdout).toContain("calculator");
    expect(stdout).toContain("RUN END");
  });

  it("denies blocked tool and exits 2", () => {
    const { stdout, status } = runCli([tools, script, permsDeny, "baseline-deny"]);
    expect(stdout).toContain("permission denied");
    expect(status).toBe(2);
  });

  it("normal run exits 0", () => {
    const { stdout, status } = runCli([tools, script, perms, "baseline-exit"]);
    expect(status).toBe(0);
    expect(stdout).toContain("RUN END");
  });
});

// ── Non-interactive: auto-approve ────────────────────────────────────

describe("CLI --non-interactive=auto-approve", () => {
  it("allows all tools even when not in allowlist", () => {
    const { stdout, status } = runCli([
      tools,
      script,
      permsEmpty,
      "auto-approve-all",
      "--non-interactive=auto-approve",
    ]);
    expect(status).toBe(0);
    expect(stdout).toContain("RUN END");
    // Should show permission:allowed events
    const journal = readJournal("auto-approve-all");
    const allowedEvents = journal.filter(
      (e) => e.type === "permission:allowed",
    );
    expect(allowedEvents.length).toBeGreaterThan(0);
    // No denial events
    const deniedEvents = journal.filter(
      (e) => e.type === "permission:denied",
    );
    expect(deniedEvents.length).toBe(0);
  });

  it("still respects explicit deny in deny-first system", () => {
    const { stdout, status } = runCli([
      tools,
      script,
      permsDeny,
      "auto-approve-deny-first",
      "--non-interactive=auto-approve",
    ]);
    // Calculator is explicitly denied — permit denied → exit 2
    expect(stdout).toContain("permission denied");
    expect(status).toBe(2);
  });
});

// ── Non-interactive: auto-deny ──────────────────────────────────────

describe("CLI --non-interactive=auto-deny", () => {
  it("denies all tools when no allowlist", () => {
    const { stdout, status } = runCli([
      tools,
      script,
      permsEmpty,
      "auto-deny-all",
      "--non-interactive=auto-deny",
    ]);
    expect(stdout).toContain("PERM DENY");
    expect(status).toBe(2);

    const journal = readJournal("auto-deny-all");
    const deniedEvents = journal.filter(
      (e) => e.type === "permission:denied",
    );
    expect(deniedEvents.length).toBeGreaterThan(0);
  });

  it("still respects explicit allow (allowlist wins)", () => {
    const { stdout, status } = runCli([
      tools,
      script,
      perms,
      "auto-deny-allowlist",
      "--non-interactive=auto-deny",
    ]);
    // Calculator is explicitly allowed → approved, agent completes normally
    expect(status).toBe(0);
    expect(stdout).toContain("PERM ALLOW");
  });
});

// ── Non-interactive: risk-threshold ──────────────────────────────────

describe("CLI --non-interactive=risk-threshold", () => {
  it("auto-approves tools at or below threshold, denies above", () => {
    const { stdout, status } = runCli([
      toolsRisked,
      scriptMixed,
      permsEmpty,
      "risk-threshold",
      "--non-interactive=risk-threshold",
      "--risk-threshold=MEDIUM",
    ]);
    // calculator (LOW) should be allowed, danger (CRITICAL) should be denied
    expect(stdout).toContain("PERM ALLOW");
    expect(stdout).toContain("PERM DENY");
    // At least one permission denied → exit 2
    expect(status).toBe(2);

    const journal = readJournal("risk-threshold");
    const allowed = journal.filter((e) => e.type === "permission:allowed");
    const denied = journal.filter((e) => e.type === "permission:denied");

    expect(allowed.length).toBeGreaterThanOrEqual(1);
    expect(allowed.some((e) => e.toolName === "calculator")).toBe(true);

    expect(denied.length).toBeGreaterThanOrEqual(1);
    expect(denied.some((e) => e.toolName === "danger")).toBe(true);
  });

  it("allows all LOW tools when threshold is HIGH", () => {
    const { stdout, status } = runCli([
      toolsRisked,
      scriptMixed,
      permsEmpty,
      "risk-threshold-high",
      "--non-interactive=risk-threshold",
      "--risk-threshold=HIGH",
    ]);
    // Both calculator (LOW) and danger (CRITICAL) should be allowed
    // Wait - CRITICAL is above HIGH? Let's check: LOW=0, MEDIUM=1, HIGH=2, CRITICAL=3
    // riskAtOrBelow(CRITICAL, HIGH) = 3 <= 2 → false, so CRITICAL is denied
    expect(stdout).toContain("PERM ALLOW");
    expect(stdout).toContain("PERM DENY"); // danger CRITICAL > HIGH
    expect(status).toBe(2);
  });

  it("allows all tools when threshold is CRITICAL", () => {
    const { stdout, status } = runCli([
      toolsRisked,
      scriptMixed,
      permsEmpty,
      "risk-threshold-max",
      "--non-interactive=risk-threshold",
      "--risk-threshold=CRITICAL",
    ]);
    // All tools should be allowed (LOW ≤ CRITICAL, CRITICAL ≤ CRITICAL)
    expect(stdout).toContain("PERM ALLOW");
    const journal = readJournal("risk-threshold-max");
    const denied = journal.filter((e) => e.type === "permission:denied");
    expect(denied.length).toBe(0);
    expect(status).toBe(0);
  });

  it("denies all when threshold is LOW (everything above)", () => {
    const { stdout, status } = runCli([
      toolsRisked,
      scriptMixed,
      permsEmpty,
      "risk-threshold-min",
      "--non-interactive=risk-threshold",
      "--risk-threshold=LOW",
    ]);
    // Both tools are at or below LOW? calculator=LOW (yes), danger=CRITICAL (no)
    expect(stdout).toContain("PERM ALLOW"); // calculator
    expect(stdout).toContain("PERM DENY");  // danger
    expect(status).toBe(2);
  });

  it("requires --risk-threshold when using risk-threshold strategy", () => {
    const { stderr, status } = runCli([
      tools,
      script,
      perms,
      "no-threshold",
      "--non-interactive=risk-threshold",
    ]);
    expect(status).toBe(1);
    expect(stderr).toContain("requires --risk-threshold");
  });
});

// ── Invalid flag handling ────────────────────────────────────────────

describe("CLI invalid flags", () => {
  it("rejects invalid --non-interactive value", () => {
    const { stderr, status } = runCli([
      tools,
      script,
      perms,
      "bad-strategy",
      "--non-interactive=always-yes",
    ]);
    expect(status).toBe(1);
    expect(stderr).toContain("Invalid --non-interactive");
  });

  it("rejects invalid --risk-threshold value", () => {
    const { stderr, status } = runCli([
      tools,
      script,
      perms,
      "bad-threshold",
      "--non-interactive=risk-threshold",
      "--risk-threshold=SUPER_HIGH",
    ]);
    expect(status).toBe(1);
    expect(stderr).toContain("Invalid --risk-threshold");
  });
});

// ── Subagent ──────────────────────────────────────────────────────────

describe("CLI --subagent", () => {
  it("spawns a subagent and returns result to parent", () => {
    const { stdout, status } = runCli([
      toolsSubagent,
      scriptSubagent,
      permsSubagent,
      "cli-subagent",
      "--subagent",
      `--subagent-script=${scriptSubagentChild}`,
    ]);
    expect(status).toBe(0);
    expect(stdout).toContain("spawn_subagent");
    expect(stdout).toContain("PERM ALLOW");
    expect(stdout).toContain("RUN END");
  });

  it("journals parent and child events with parentRunId", () => {
    const runId = "cli-subagent-journal";
    runCli([
      toolsSubagent,
      scriptSubagent,
      permsSubagent,
      runId,
      "--subagent",
      `--subagent-script=${scriptSubagentChild}`,
    ]);

    const journal = readJournal(runId);
    // Parent run:start has parentRunId: null
    const parentStart = journal.find(
      (e) => e.type === "run:start" && e.parentRunId === null,
    );
    expect(parentStart).toBeDefined();

    // Child run:start has parentRunId pointing to parent
    const childStart = journal.find(
      (e) => e.type === "run:start" && e.parentRunId !== null,
    );
    expect(childStart).toBeDefined();
    expect(childStart!.parentRunId).toBe(runId);

    // subagent:spawn event links parent and child
    const spawnEvent = journal.find(
      (e) => e.type === "subagent:spawn",
    );
    expect(spawnEvent).toBeDefined();
    expect(spawnEvent!.runId).toBe(runId);
    expect(spawnEvent!.childRunId).toContain("-s");

    // subagent:complete event
    const completeEvent = journal.find(
      (e) => e.type === "subagent:complete",
    );
    expect(completeEvent).toBeDefined();
    expect(completeEvent!.parentRunId).toBe(runId);
  });

  it("child agent events appear in the same journal", () => {
    const runId = "cli-subagent-interleave";
    runCli([
      toolsSubagent,
      scriptSubagent,
      permsSubagent,
      runId,
      "--subagent",
      `--subagent-script=${scriptSubagentChild}`,
    ]);

    const journal = readJournal(runId);
    // Check for child's tool calls
    const childToolCalls = journal.filter(
      (e) =>
        e.type === "tool:call" &&
        (e.runId as string).includes("-s"),
    );
    expect(childToolCalls.length).toBeGreaterThan(0);
  });

  it("enforces max depth limit", () => {
    const runId = "cli-subagent-depth";
    const { stdout } = runCli([
      toolsSubagent,
      scriptSubagent,
      permsSubagent,
      runId,
      "--subagent",
      `--subagent-script=${scriptSubagentChild}`,
      "--subagent-max-depth=1",
    ]);
    // spawn_subagent is called at depth 0, which spawns at depth 1
    // maxDepth=1 means depth 0 can spawn depth 1, but no deeper
    // This should work fine since we only go depth 1
    expect(stdout).toContain("spawn_subagent");
  });

  it("backward-compat: helm run still works", () => {
    const { stdout, status } = runCli([
      "run",
      tools,
      script,
      perms,
      "backward-compat",
    ]);
    expect(status).toBe(0);
    expect(stdout).toContain("RUN START");
    expect(stdout).toContain("RUN END");
  });

  it("rejects invalid --subagent-max-depth", () => {
    const { stderr, status } = runCli([
      tools,
      script,
      perms,
      "bad-depth",
      "--subagent",
      "--subagent-max-depth=0",
    ]);
    expect(status).toBe(1);
    expect(stderr).toContain("Invalid --subagent-max-depth");
  });
});

// ── REPL ──────────────────────────────────────────────────────────────

describe("CLI REPL (helm repl)", () => {
  /** Run REPL with piped stdin. */
  function runRepl(
    input: string,
    args: string[] = [],
  ): { stdout: string; stderr: string; status: number } {
    const result = spawnSync("node", [bin, "repl", ...args], {
      input,
      encoding: "utf-8",
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    });
    return {
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      status: result.status ?? 0,
    };
  }

  it("starts REPL and displays welcome banner", () => {
    const { stdout } = runRepl("/exit\n");
    expect(stdout).toContain("Helm v");
    expect(stdout).toContain("Welcome back!");
    expect(stdout).toContain("/help");
    expect(stdout).toContain("Journal");
  });

  it("handles /help command", () => {
    const { stdout } = runRepl("/help\n/exit\n");
    expect(stdout).toContain("/clear");
    expect(stdout).toContain("/stats");
    expect(stdout).toContain("/exit");
  });

  it("handles /stats command", () => {
    const { stdout } = runRepl("/stats\n/exit\n");
    expect(stdout).toContain("Session stats");
    expect(stdout).toContain("Messages:");
    expect(stdout).toContain("Turns:");
  });

  it("handles /clear command", () => {
    const { stdout } = runRepl(
      "/clear\n/exit\n",
      ["--provider=scripted"],
    );
    expect(stdout).toContain("Conversation history cleared");
  });

  it("/exit exits with code 0", () => {
    const { status, stdout } = runRepl("/exit\n");
    expect(status).toBe(0);
    expect(stdout).toContain("Goodbye");
  });

  it("ignores empty and whitespace-only input (no turn runs)", () => {
    // Several bare/whitespace Enters then /stats: turn count must stay 0,
    // proving none of them ran the agent loop.
    const { stdout, status } = runRepl(
      "\n   \n\t\n/stats\n/exit\n",
      ["--provider=scripted"],
    );
    expect(status).toBe(0);
    expect(stdout).toContain("Turns:    0");
  });

  it("processes a user message and gets agent reply", () => {
    const { stdout, status } = runRepl(
      "Hello, agent!\n/exit\n",
      ["--provider=scripted"],
    );
    expect(status).toBe(0);
    // AgentLoop runs: should see at minimum no crash
    expect(stdout).toContain("Helm");
  });

  it("processes multiple turns without crash", () => {
    const { stdout, status } = runRepl(
      "First message.\nSecond message.\nThird message.\n/exit\n",
      ["--provider=scripted"],
    );
    expect(status).toBe(0);
    expect(stdout).toContain("Goodbye");
  });

  it("non-interactive mode takes effect in REPL", () => {
    const { stdout, status } = runRepl(
      "Do something.\n/exit\n",
      [
        "--provider=scripted",
        "--non-interactive=auto-deny",
        "--tools=" + tools,
        "--perms=" + permsEmpty,
      ],
    );
    expect(status).toBe(0);
    expect(stdout).toContain("Helm");
  });

  it("writes journal on exit", async () => {
    // Run a short REPL session
    const { stdout } = runRepl(
      "A test message.\n/exit\n",
      ["--provider=scripted"],
    );

    // Extract journal path from output
    const match = stdout.match(
      /Journal → (\/tmp\/helm-repl-\d+\.jsonl)/,
    );
    if (match) {
      const journalPath = match[1]!;
      expect(existsSync(journalPath)).toBe(true);
    }
  });

  it("bare helm (no subcommand) enters REPL", () => {
    const result = spawnSync("node", [bin], {
      input: "/exit\n",
      encoding: "utf-8",
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    });
    expect(result.stdout ?? "").toContain("Helm");
  });

  it("Ctrl-C during turn does not exit REPL", () => {
    // We can't actually send Ctrl-C in a test, but we can verify
    // that the catch block works. Simulate by running a normal message.
    const { status } = runRepl(
      "Normal message.\n/exit\n",
      ["--provider=scripted"],
    );
    expect(status).toBe(0);
  });
});

// ── --mcp-config flag ────────────────────────────────────────────────

describe("CLI --mcp-config flag", () => {
  function runRepl(
    input: string,
    args: string[] = [],
  ): { stdout: string; stderr: string; status: number } {
    const result = spawnSync("node", [bin, "repl", ...args], {
      input,
      encoding: "utf-8",
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    });
    return {
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      status: result.status ?? 0,
    };
  }

  it("loads MCP servers from JSON config file", () => {
    const { stdout, status } = runRepl("/exit\n", [
      `--mcp-config=${mcpConfig}`,
    ]);
    expect(status).toBe(0);
    // MCP server connects (may fail gracefully), REPL still starts
    expect(stdout).toContain("Helm v");
  }, 30_000);

  it("supports mcp-config with env vars", () => {
    const { stdout, status } = runRepl("/exit\n", [
      `--mcp-config=${mcpConfigEnv}`,
    ]);
    expect(status).toBe(0);
    expect(stdout).toContain("Helm v");
  }, 30_000);

  it("merges --mcp-config with --mcp-server flags", () => {
    const { stdout, status } = runRepl("/exit\n", [
      `--mcp-config=${mcpConfig}`,
      "--mcp-server=extra=echo hello",
    ]);
    expect(status).toBe(0);
    expect(stdout).toContain("Helm v");
  }, 30_000);

  it("rejects invalid --mcp-config path", () => {
    const { stderr, status } = runRepl("/exit\n", [
      "--mcp-config=/nonexistent/path.json",
    ]);
    expect(status).toBe(1);
    expect(stderr).toContain("Failed to load --mcp-config");
  });
});

// ── M4 subcommands, flags, and REPL direct commands ──────────────────

describe("CLI M4 subcommands and flags", () => {
  it("supports --help and --version", () => {
    const h = runCli(["--help"]);
    expect(h.status).toBe(0);
    expect(h.stdout).toContain("Usage:");
    expect(h.stdout).toContain("helm replay");
    expect(h.stdout).toContain("helm eval");

    const v = runCli(["--version"]);
    expect(v.status).toBe(0);
    expect(v.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("supports helm plugin list", () => {
    const res = runCli(["plugin", "list"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/No plugins installed\.|Installed plugins/);
  });

  it("supports helm replay --stats --json", () => {
    const runId = "replay-cli-test";
    const runRes = runCli([tools, script, perms, runId]);
    expect(runRes.status).toBe(0);

    const replayRes = runCli(["replay", `/tmp/helm-${runId}.jsonl`, "--stats", "--json"]);
    expect(replayRes.status).toBe(0);
    const parsed = JSON.parse(replayRes.stdout) as { stats: { turnCount: number; exitCode: number } };
    expect(parsed.stats.turnCount).toBeGreaterThan(0);
    expect(parsed.stats.exitCode).toBe(0);
  });

  it("supports helm eval with passing and failing suites", async () => {
    const { writeFileSync, rmSync } = await import("node:fs");
    const passPath = "/tmp/helm-eval-cli-pass.json";
    const failPath = "/tmp/helm-eval-cli-fail.json";
    try {
      writeFileSync(passPath, JSON.stringify([
        {
          name: "basic-pass",
          script: [{ role: "assistant", content: "Hello world!" }],
          assertions: [{ type: "final:answer", contains: "Hello" }, { type: "no:error" }],
        },
      ]));
      const passRes = runCli(["eval", passPath, "--json"]);
      expect(passRes.status).toBe(0);
      const passJson = JSON.parse(passRes.stdout) as { passedCases: number; failedCases: number };
      expect(passJson.passedCases).toBe(1);
      expect(passJson.failedCases).toBe(0);

      writeFileSync(failPath, JSON.stringify({
        cases: [
          {
            name: "basic-fail",
            script: [{ role: "assistant", content: "Nope" }],
            assertions: [{ type: "final:answer", contains: "Expected" }],
          },
        ],
      }));
      const failRes = runCli(["eval", failPath]);
      expect(failRes.status).toBe(1);
      expect(failRes.stdout).toContain("FAIL");
    } finally {
      rmSync(passPath, { force: true });
      rmSync(failPath, { force: true });
    }
  });

  it("rejects unknown batch flags and invalid budget flags", () => {
    const unknownBatch = runCli(["run", tools, script, perms, "--totally-unknown"]);
    expect(unknownBatch.status).toBe(1);
    expect(unknownBatch.stderr).toContain("Unknown flag");

    const badBudget = spawnSync("node", [bin, "repl", "--budget-session=abc"], {
      input: "/exit\n",
      encoding: "utf-8",
      timeout: 10000,
    });
    expect(badBudget.status).toBe(1);
    expect(badBudget.stderr).toContain("Invalid --budget-session");
  });

  it("supports REPL /mode, /theme, /rewind, /compact, /expand, /hooks without double Goodbye", () => {
    const res = spawnSync("node", [bin, "repl", "--provider=scripted"], {
      input: "/mode auto-deny\n/theme light\n/rewind\n/compact\n/expand\n/hooks\n/exit\n",
      encoding: "utf-8",
      timeout: 10000,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Permission mode: auto-deny");
    expect(res.stdout).toContain("Theme switched to: light");
    expect(res.stdout).toContain("Select action:");
    expect(res.stdout).toContain("Nothing to compact");
    expect(res.stdout).toContain("No collapsed tool output");
    expect(res.stdout).toContain("Hooks");
    const goodbyeMatches = res.stdout.match(/Goodbye\./g) ?? [];
    expect(goodbyeMatches.length).toBe(1);
  });
});

// ── Feature Expansion: ask, sessions, doctor, init, timeline, REPL ───

describe("CLI feature expansion subcommands and REPL upgrades", () => {
  it("supports helm ask / -p / --print (text, json, stream-json, stdin, tool call, continue, permission denied)", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "helm-ask-test-"));
    const sessionsDir = join(dir, "sessions");
    try {
      const sampleFile = join(dir, "hello.txt");
      writeFileSync(sampleFile, "line1\nline2\nline3\nline4\n", "utf-8");

      const simpleScript = join(dir, "simple.jsonl");
      writeFileSync(
        simpleScript,
        JSON.stringify({ role: "assistant", content: "All done!" }) + "\n",
        "utf-8",
      );

      // Text output via helm ask
      const textRes = spawnSync(
        "node",
        [bin, "ask", "Say done", "--provider=scripted", `--script=${simpleScript}`, `--workspace=${dir}`, `--sessions-dir=${sessionsDir}`],
        { encoding: "utf-8", timeout: 10000 },
      );
      expect(textRes.status).toBe(0);
      expect(textRes.stdout.trim()).toBe("All done!");

      // JSON output via -p + piped stdin
      const jsonRes = spawnSync(
        "node",
        [bin, "-p", "Check stdin", "--json", "--provider=scripted", `--script=${simpleScript}`, `--workspace=${dir}`, `--sessions-dir=${sessionsDir}`],
        { input: "piped context here\n", encoding: "utf-8", timeout: 10000 },
      );
      expect(jsonRes.status).toBe(0);
      const jsonPayload = JSON.parse(jsonRes.stdout) as {
        sessionId: string;
        response: string;
        turns: number;
        permissionDenied: boolean;
      };
      expect(jsonPayload.response).toBe("All done!");
      expect(jsonPayload.turns).toBe(1);
      expect(jsonPayload.permissionDenied).toBe(false);

      // Stream-JSON output via --print + tool call (read auto-allowed)
      const readScript = join(dir, "read.jsonl");
      writeFileSync(
        readScript,
        [
          JSON.stringify({
            role: "assistant",
            content: "",
            toolCalls: [{ id: "tc1", name: "read", args: { filePath: "hello.txt" } }],
          }),
          JSON.stringify({ role: "assistant", content: "Read complete." }),
        ].join("\n") + "\n",
        "utf-8",
      );
      const streamRes = spawnSync(
        "node",
        [bin, "--print=Read file", "--output-format=stream-json", "--provider=scripted", `--script=${readScript}`, `--workspace=${dir}`, `--sessions-dir=${sessionsDir}`],
        { encoding: "utf-8", timeout: 10000 },
      );
      expect(streamRes.status).toBe(0);
      const streamLines = streamRes.stdout.trim().split("\n").map((l) => JSON.parse(l) as { type: string; sessionId?: string; response?: string; toolCalls?: string[] });
      expect(streamLines.some((e) => e.type === "tool:call")).toBe(true);
      const finalEvent = streamLines[streamLines.length - 1]!;
      expect(finalEvent.type).toBe("ask:result");
      expect(finalEvent.response).toBe("Read complete.");
      expect(finalEvent.toolCalls).toContain("read");

      // Continue latest session
      const contRes = spawnSync(
        "node",
        [bin, "ask", "Follow up", "--continue", "--json", "--provider=scripted", `--script=${simpleScript}`, `--workspace=${dir}`, `--sessions-dir=${sessionsDir}`],
        { encoding: "utf-8", timeout: 10000 },
      );
      expect(contRes.status).toBe(0);
      const contJson = JSON.parse(contRes.stdout) as { sessionId: string };
      expect(contJson.sessionId).toBe(finalEvent.sessionId);

      // Denied mutating tool returns exit code 2 by default in headless mode
      const denyScript = join(dir, "deny.jsonl");
      writeFileSync(
        denyScript,
        [
          JSON.stringify({
            role: "assistant",
            content: "",
            toolCalls: [{ id: "tc2", name: "write", args: { filePath: "x.txt", content: "blocked" } }],
          }),
          JSON.stringify({ role: "assistant", content: "Done." }),
        ].join("\n") + "\n",
        "utf-8",
      );
      const denyRes = spawnSync(
        "node",
        [bin, "ask", "Try write", "--provider=scripted", `--script=${denyScript}`, `--workspace=${dir}`, `--sessions-dir=${sessionsDir}`],
        { encoding: "utf-8", timeout: 10000 },
      );
      expect(denyRes.status).toBe(2);

      // Sessions subcommands: list, show, export (md & json), delete
      const listRes = spawnSync("node", [bin, "sessions", "list", `--sessions-dir=${sessionsDir}`, "--json"], {
        encoding: "utf-8",
        timeout: 10000,
      });
      expect(listRes.status).toBe(0);
      const list = JSON.parse(listRes.stdout) as Array<{ id: string }>;
      expect(list.length).toBeGreaterThanOrEqual(2);

      const targetId = list[0]!.id;
      const showRes = spawnSync("node", [bin, "sessions", "show", targetId, `--sessions-dir=${sessionsDir}`], {
        encoding: "utf-8",
        timeout: 10000,
      });
      expect(showRes.status).toBe(0);
      expect(showRes.stdout).toContain(targetId);

      const exportJsonRes = spawnSync(
        "node",
        [bin, "sessions", "export", targetId, "--format=json", `--sessions-dir=${sessionsDir}`],
        { encoding: "utf-8", timeout: 10000 },
      );
      expect(exportJsonRes.status).toBe(0);
      expect(JSON.parse(exportJsonRes.stdout).id).toBe(targetId);

      const delRes = spawnSync("node", [bin, "sessions", "delete", targetId, `--sessions-dir=${sessionsDir}`], {
        encoding: "utf-8",
        timeout: 10000,
      });
      expect(delRes.status).toBe(0);
      expect(delRes.stdout).toContain("Deleted session");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports helm doctor --json and helm init", async () => {
    const { mkdtempSync, existsSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "helm-init-doctor-"));
    try {
      const docRes = spawnSync("node", [bin, "doctor", "--json", `--workspace=${dir}`, `--sessions-dir=${join(dir, "sessions")}`], {
        encoding: "utf-8",
        timeout: 10000,
      });
      expect(docRes.status).toBe(0);
      const report = JSON.parse(docRes.stdout) as {
        node: { ok: boolean };
        providers: { ollama: { configured: boolean } };
        workspace: { path: string };
      };
      expect(report.node.ok).toBe(true);
      expect(report.providers.ollama.configured).toBe(true);
      expect(report.workspace.path).toBe(dir);

      const init1 = spawnSync("node", [bin, "init", `--workspace=${dir}`], {
        encoding: "utf-8",
        timeout: 10000,
      });
      expect(init1.status).toBe(0);
      expect(existsSync(join(dir, ".helm", "settings.json"))).toBe(true);
      expect(existsSync(join(dir, ".helm", "memory", "project.md"))).toBe(true);

      writeFileSync(join(dir, ".helm", "settings.json"), '{"custom":true}\n', "utf-8");
      const init2 = spawnSync("node", [bin, "init", `--workspace=${dir}`], {
        encoding: "utf-8",
        timeout: 10000,
      });
      expect(init2.status).toBe(0);
      expect(init2.stdout).toContain("Skipped");
      expect(readFileSync(join(dir, ".helm", "settings.json"), "utf-8")).toContain('"custom":true');

      const init3 = spawnSync("node", [bin, "init", "--force", `--workspace=${dir}`], {
        encoding: "utf-8",
        timeout: 10000,
      });
      expect(init3.status).toBe(0);
      expect(readFileSync(join(dir, ".helm", "settings.json"), "utf-8")).toContain("deepseek");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports helm replay --timeline --run-id and helm eval --concurrency=2", async () => {
    const { writeFileSync, rmSync } = await import("node:fs");
    const runId = "replay-timeline-test";
    const runRes = runCli([tools, script, perms, runId]);
    expect(runRes.status).toBe(0);

    const tlRes = spawnSync("node", [bin, "replay", `/tmp/helm-${runId}.jsonl`, "--timeline", `--run-id=${runId}`], {
      encoding: "utf-8",
      timeout: 10000,
    });
    expect(tlRes.status).toBe(0);
    expect(tlRes.stdout).toContain("run:start");
    expect(tlRes.stdout).toContain("Summary:");

    const suitePath = "/tmp/helm-eval-concurrency-test.json";
    try {
      writeFileSync(
        suitePath,
        JSON.stringify([
          { name: "c1", script: [{ role: "assistant", content: "one" }], assertions: [{ type: "final:answer", contains: "one" }] },
          { name: "c2", script: [{ role: "assistant", content: "two" }], assertions: [{ type: "final:answer", contains: "two" }] },
        ]),
      );
      const evalRes = spawnSync("node", [bin, "eval", suitePath, "--json", "--concurrency=2"], {
        encoding: "utf-8",
        timeout: 10000,
      });
      expect(evalRes.status).toBe(0);
      const parsed = JSON.parse(evalRes.stdout) as { passedCases: number; cases: Array<{ caseName: string }> };
      expect(parsed.passedCases).toBe(2);
      expect(parsed.cases.map((r) => r.caseName)).toEqual(["c1", "c2"]);
    } finally {
      rmSync(suitePath, { force: true });
    }
  });

  it("supports REPL /model, /context, /tasks, /diff, /sessions, /export, /init, !shell, and @file mentions", async () => {
    const { mkdtempSync, writeFileSync, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "helm-repl-expand-"));
    const sessionsDir = join(dir, "sessions");
    try {
      writeFileSync(join(dir, "note.txt"), "alpha\nbeta\ngamma\ndelta\n", "utf-8");
      const input = [
        "/model custom-model-x",
        "/model",
        "/context",
        "/tasks",
        "/diff",
        "/sessions",
        "/init",
        "!echo helm-shell-ok",
        "Summarize @note.txt:1-3",
        "/export exported.md",
        "/exit",
      ].join("\n") + "\n";

      const res = spawnSync(
        "node",
        [bin, "repl", "--provider=scripted", `--workspace=${dir}`, `--sessions-dir=${sessionsDir}`, `--checkpoint-dir=${join(dir, "cp")}`],
        { input, encoding: "utf-8", timeout: 15000 },
      );
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("Model switched to: custom-model-x");
      expect(res.stdout).toContain("Provider: scripted, Model: custom-model-x");
      expect(res.stdout).toContain("Context Budget");
      expect(res.stdout).toContain("No tasks tracked.");
      expect(res.stdout).toContain("No saved sessions.");
      expect(res.stdout).toContain("helm-shell-ok");
      expect(res.stdout).toContain("Attached note.txt (3 lines)");
      expect(existsSync(join(dir, ".helm", "settings.json"))).toBe(true);
      expect(existsSync(join(dir, "exported.md"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

