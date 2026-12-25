import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ToolRuntime } from "./tool-runtime.js";
import { registerGitTools } from "./git-tools.js";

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
});
