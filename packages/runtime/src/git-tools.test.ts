import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RiskLevel } from "@helm/core";
import { ToolRuntime } from "./tool-runtime.js";
import {
  registerGitTools,
  validateBranchName,
  isSensitivePath,
  GIT_TOOL_RISK_LEVELS,
} from "./git-tools.js";

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-git-tools-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "a.txt"), "hello\n", "utf-8");
  execFileSync("git", ["add", "a.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir });
  return dir;
}

describe("git-tools", () => {
  it("reports status, diff (working + staged), and log", async () => {
    const dir = initRepo();
    try {
      const tr = new ToolRuntime();
      registerGitTools(tr, dir);

      const cleanStatus = JSON.parse(await tr.execute("git_status", {}));
      expect(cleanStatus.branch).toBe("main");
      expect(cleanStatus.clean).toBe(true);

      fs.writeFileSync(path.join(dir, "a.txt"), "hello\nworld\n", "utf-8");
      fs.writeFileSync(path.join(dir, "new.txt"), "untracked\n", "utf-8");

      const dirtyStatus = JSON.parse(await tr.execute("git_status", {}));
      expect(dirtyStatus.clean).toBe(false);
      expect(dirtyStatus.unstaged).toContain("a.txt");
      expect(dirtyStatus.untracked).toContain("new.txt");

      const workDiff = JSON.parse(await tr.execute("git_diff", { filePath: "a.txt" }));
      expect(workDiff.diff).toContain("+world");
      expect(workDiff.staged).toBe(false);

      execFileSync("git", ["add", "a.txt"], { cwd: dir });
      const stagedDiff = JSON.parse(await tr.execute("git_diff", { staged: true }));
      expect(stagedDiff.diff).toContain("+world");

      const logRes = JSON.parse(await tr.execute("git_log", { limit: 5 }));
      expect(logRes.commits).toHaveLength(1);
      expect(logRes.commits[0].subject).toBe("initial commit");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks workspace escapes and validates git_log limit", async () => {
    const dir = initRepo();
    try {
      const tr = new ToolRuntime();
      registerGitTools(tr, dir);

      expect(await tr.execute("git_diff", { filePath: "../outside.txt" })).toContain("Workspace escape blocked");
      expect(await tr.execute("git_log", { filePath: "../outside.txt" })).toContain("Workspace escape blocked");
      expect(await tr.execute("git_log", { limit: 0 })).toContain("positive integer");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles unborn repository with no commits gracefully in git_status and git_log", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helm-git-unborn-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir });
      const tr = new ToolRuntime();
      registerGitTools(tr, dir);

      const status = JSON.parse(await tr.execute("git_status", {}));
      expect(status.branch).toBe("main");
      expect(status.clean).toBe(true);

      const log = JSON.parse(await tr.execute("git_log", {}));
      expect(log.commits).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers all 6 git tools with accurate risk levels", () => {
    const dir = initRepo();
    try {
      const tr = new ToolRuntime();
      registerGitTools(tr, dir);

      expect(tr.get("git_status")?.riskLevel).toBe(RiskLevel.LOW);
      expect(tr.get("git_diff")?.riskLevel).toBe(RiskLevel.LOW);
      expect(tr.get("git_log")?.riskLevel).toBe(RiskLevel.LOW);
      expect(tr.get("git_branch")?.riskLevel).toBe(RiskLevel.MEDIUM);
      expect(tr.get("git_stage")?.riskLevel).toBe(RiskLevel.MEDIUM);
      expect(tr.get("git_commit")?.riskLevel).toBe(RiskLevel.HIGH);
      expect(GIT_TOOL_RISK_LEVELS).toEqual({
        git_status: RiskLevel.LOW,
        git_diff: RiskLevel.LOW,
        git_log: RiskLevel.LOW,
        git_branch: RiskLevel.MEDIUM,
        git_stage: RiskLevel.MEDIUM,
        git_commit: RiskLevel.HIGH,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates branch names strictly against ref-format and flag-injection rules", () => {
    expect(validateBranchName("feature/sprint-3")).toBeNull();
    expect(validateBranchName("fix/issue_42.1")).toBeNull();
    expect(validateBranchName("main")).toBeNull();

    const invalid = [
      "",
      "   ",
      "-D",
      "--force",
      "foo..bar",
      "bad name",
      "foo~1",
      "foo^2",
      "a:b",
      "a?b",
      "a*b",
      "a[0]",
      "a\\b",
      "branch.lock",
      "dir/sub.lock",
      ".hidden",
      "dir/.hidden",
      "a//b",
      "/leading",
      "trailing/",
      "foo\nbar",
      "@",
      "main@{0}",
    ];
    for (const name of invalid) {
      expect(validateBranchName(name), `expected "${name}" to be invalid`).not.toBeNull();
    }
  });

  it("lists, creates, and checks out branches safely via git_branch", async () => {
    const dir = initRepo();
    try {
      const tr = new ToolRuntime();
      registerGitTools(tr, dir);

      const list1 = JSON.parse(await tr.execute("git_branch", {}));
      expect(list1.action).toBe("list");
      expect(list1.current).toBe("main");
      expect(list1.branches.map((b: { name: string }) => b.name)).toEqual(["main"]);

      // Reject flag injection and bad startPoint
      expect(await tr.execute("git_branch", { action: "create", name: "-D" })).toContain("invalid branch name");
      expect(await tr.execute("git_branch", { action: "create", name: "feat/ok", startPoint: "--all" })).toContain("invalid startPoint");
      expect(await tr.execute("git_branch", { action: "delete", name: "main" })).toContain("action must be");

      const created = JSON.parse(
        await tr.execute("git_branch", { action: "create", name: "feat/work", startPoint: "main" }),
      );
      expect(created).toEqual({
        action: "create",
        branch: "feat/work",
        startPoint: "main",
        created: true,
      });

      const checkedOut = JSON.parse(
        await tr.execute("git_branch", { action: "checkout", name: "feat/work" }),
      );
      expect(checkedOut).toEqual({
        action: "checkout",
        branch: "feat/work",
        checkedOut: true,
      });

      const list2 = JSON.parse(await tr.execute("git_branch", { action: "list" }));
      expect(list2.current).toBe("feat/work");
      expect(list2.branches).toHaveLength(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("identifies sensitive paths accurately while allowing .env.example and .env.sample", () => {
    expect(isSensitivePath(".env")).toBe(true);
    expect(isSensitivePath(".env.local")).toBe(true);
    expect(isSensitivePath("config/.env.production")).toBe(true);
    expect(isSensitivePath("certs/tls.pem")).toBe(true);
    expect(isSensitivePath("server.key")).toBe(true);
    expect(isSensitivePath("ssh/id_rsa")).toBe(true);
    expect(isSensitivePath("id_ed25519")).toBe(true);
    expect(isSensitivePath("credentials.json")).toBe(true);
    expect(isSensitivePath("my_secret.json")).toBe(true);
    expect(isSensitivePath("secrets/token.txt")).toBe(true);

    expect(isSensitivePath(".env.example")).toBe(false);
    expect(isSensitivePath(".env.sample")).toBe(false);
    expect(isSensitivePath("src/index.ts")).toBe(false);
    expect(isSensitivePath("README.md")).toBe(false);
  });

  it("stages files via git_stage with workspace guard and sensitive-file protection", async () => {
    const dir = initRepo();
    try {
      const tr = new ToolRuntime();
      registerGitTools(tr, dir);

      fs.writeFileSync(path.join(dir, "good.ts"), "export const x = 1;\n");
      fs.writeFileSync(path.join(dir, ".env"), "SECRET=123\n");
      fs.writeFileSync(path.join(dir, ".env.example"), "SECRET=\n");
      fs.writeFileSync(path.join(dir, "server.key"), "PRIVATE\n");

      // Missing paths/all
      expect(await tr.execute("git_stage", {})).toContain("specify either non-empty paths or all: true");
      // Workspace escape blocked
      expect(await tr.execute("git_stage", { paths: ["../outside.txt"] })).toContain("Workspace escape blocked");
      // Direct sensitive file blocked
      expect(await tr.execute("git_stage", { paths: [".env"] })).toContain("refusing to stage sensitive file");
      // Directory "." and all: true also catch sensitive files before staging anything
      expect(await tr.execute("git_stage", { paths: ["."] })).toContain("refusing to stage sensitive file");
      expect(await tr.execute("git_stage", { all: true })).toContain("refusing to stage sensitive file");

      // Safe files + .env.example succeed
      const stagedRes = JSON.parse(
        await tr.execute("git_stage", { paths: ["good.ts", ".env.example"] }),
      );
      expect(stagedRes.staged).toEqual([".env.example", "good.ts"]);

      // Explicit allowSensitive: true overrides guard
      const overrideRes = JSON.parse(
        await tr.execute("git_stage", { paths: [".env"], allowSensitive: true }),
      );
      expect(overrideRes.staged).toContain(".env");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("commits staged changes via git_commit, enforces message & sensitive-file guards, and respects pre-commit hooks", async () => {
    const dir = initRepo();
    try {
      const tr = new ToolRuntime();
      registerGitTools(tr, dir);

      // Empty/whitespace message rejected
      expect(await tr.execute("git_commit", { message: "" })).toContain("commit message is required");
      expect(await tr.execute("git_commit", { message: "   \n  " })).toContain("commit message is required");
      // Nothing staged
      expect(await tr.execute("git_commit", { message: "empty" })).toContain("nothing staged to commit");

      // Externally staged sensitive file blocked by default
      fs.writeFileSync(path.join(dir, "credentials.json"), '{"key":"x"}\n');
      execFileSync("git", ["add", "credentials.json"], { cwd: dir });
      expect(await tr.execute("git_commit", { message: "oops" })).toContain("refusing to commit sensitive file");

      // Unstage sensitive file and stage normal file
      execFileSync("git", ["reset", "HEAD", "credentials.json"], { cwd: dir });
      fs.unlinkSync(path.join(dir, "credentials.json"));
      fs.writeFileSync(path.join(dir, "feature.ts"), "export const ok = true;\n");
      await tr.execute("git_stage", { paths: ["feature.ts"] });

      const commitRes = JSON.parse(
        await tr.execute("git_commit", { message: "feat: add feature.ts" }),
      );
      expect(commitRes.committed).toBe(true);
      expect(commitRes.hash).toMatch(/^[0-9a-f]{40}$/);
      expect(commitRes.shortHash).toBe(commitRes.hash.slice(0, 7));
      expect(commitRes.files).toEqual(["feature.ts"]);

      // Verify git pre-commit hook is NOT bypassed (never uses --no-verify)
      const hookPath = path.join(dir, ".git", "hooks", "pre-commit");
      fs.writeFileSync(hookPath, "#!/bin/sh\necho 'hook blocked' >&2\nexit 1\n", { mode: 0o755 });
      fs.writeFileSync(path.join(dir, "feature.ts"), "export const ok = false;\n");
      await tr.execute("git_stage", { paths: ["feature.ts"] });
      const hookFail = await tr.execute("git_commit", { message: "blocked by hook" });
      expect(hookFail).toContain("git commit failed");
      expect(hookFail).toContain("hook blocked");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
