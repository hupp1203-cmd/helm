import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CheckpointManager } from "./manager.js";
import { CheckpointStore } from "./store.js";

function makeTmpDir(): string {
  const dir = join(tmpdir(), `helm-checkpoint-mgr-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("CheckpointManager", () => {
  let tmpDir: string;
  let checkpointDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    checkpointDir = join(tmpDir, "checkpoints");
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates checkpoint from file edit", () => {
    const testFile = join(tmpDir, "test.ts");
    writeFileSync(testFile, "const x = 1;", "utf-8");

    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir });
    const cp = mgr.createFromFileEdit([testFile], 0, "initial edit");

    expect(cp).not.toBeNull();
    expect(cp!.type).toBe("file_edit");
    expect(cp!.files).toHaveLength(1);
    expect(cp!.files[0].content).toBe("const x = 1;");
    expect(cp!.conversationIndex).toBe(0);
    expect(cp!.description).toBe("initial edit");
  });

  it("creates checkpoint from prompt", () => {
    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir });
    const cp = mgr.createFromPrompt("fix the bug", 5);

    expect(cp).not.toBeNull();
    expect(cp!.type).toBe("prompt");
    expect(cp!.promptText).toBe("fix the bug");
    expect(cp!.conversationIndex).toBe(5);
  });

  it("creates session start checkpoint", () => {
    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir });
    const cp = mgr.createSessionStart(0);

    expect(cp).not.toBeNull();
    expect(cp!.type).toBe("session_start");
    expect(cp!.description).toBe("Session start");
  });

  it("returns null when disabled", () => {
    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir, enabled: false });
    expect(mgr.createFromFileEdit([], 0)).toBeNull();
    expect(mgr.createFromPrompt("test", 0)).toBeNull();
    expect(mgr.createSessionStart(0)).toBeNull();
  });

  it("lists checkpoints for current session", () => {
    const testFile = join(tmpDir, "list-test.ts");
    writeFileSync(testFile, "content", "utf-8");

    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir });
    mgr.createSessionStart(0);
    mgr.createFromPrompt("do something", 1);
    mgr.createFromFileEdit([testFile], 2, "edited file");

    const list = mgr.list();
    expect(list).toHaveLength(3);
    expect(list[0].type).toBe("session_start");
    expect(list[1].type).toBe("prompt");
    expect(list[2].type).toBe("file_edit");
  });

  it("auto-increments checkpoint IDs", () => {
    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir });
    const cp1 = mgr.createSessionStart(0);
    const cp2 = mgr.createFromPrompt("test", 1);
    const cp3 = mgr.createSessionStart(2);

    expect(cp1!.id).toBe("cp-001");
    expect(cp2!.id).toBe("cp-002");
    expect(cp3!.id).toBe("cp-003");
  });

  it("restores code from checkpoint", () => {
    const testFile = join(tmpDir, "restore-test.ts");
    writeFileSync(testFile, "original content", "utf-8");

    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir });
    const cp = mgr.createFromFileEdit([testFile], 0);

    // Modify the file
    writeFileSync(testFile, "modified content", "utf-8");
    expect(readFileSync(testFile, "utf-8")).toBe("modified content");

    // Restore
    const result = mgr.restore(cp!.id, "code");
    expect(result).not.toBeNull();
    expect(result!.filesRestored).toContain(testFile);
    expect(readFileSync(testFile, "utf-8")).toBe("original content");
  });

  it("restores code+conversation from checkpoint", () => {
    const testFile = join(tmpDir, "test.ts");
    writeFileSync(testFile, "content-v1", "utf-8");

    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir });
    const cp = mgr.createFromFileEdit([testFile], 3);

    const result = mgr.restore(cp!.id, "code+conversation");
    expect(result).not.toBeNull();
    expect(result!.action).toBe("code+conversation");
    expect(result!.conversationIndex).toBe(3);
    expect(result!.filesRestored).toHaveLength(1);
  });

  it("restores conversation only (no code changes)", () => {
    const testFile = join(tmpDir, "test.ts");
    writeFileSync(testFile, "original", "utf-8");

    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir });
    const cp = mgr.createFromFileEdit([testFile], 2);

    writeFileSync(testFile, "changed", "utf-8");

    const result = mgr.restore(cp!.id, "conversation");
    expect(result).not.toBeNull();
    expect(result!.filesRestored).toHaveLength(0);
    expect(result!.conversationIndex).toBe(2);
    // File should NOT be restored
    expect(readFileSync(testFile, "utf-8")).toBe("changed");
  });

  it("returns null for non-existent checkpoint restore", () => {
    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir });
    const result = mgr.restore("cp-999", "code");
    expect(result).toBeNull();
  });

  it("skips files larger than maxFileSize", () => {
    const smallFile = join(tmpDir, "small.ts");
    const largeFile = join(tmpDir, "large.ts");
    writeFileSync(smallFile, "small", "utf-8");
    writeFileSync(largeFile, "x".repeat(2 * 1024 * 1024), "utf-8"); // 2MB

    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir, maxFileSize: 1024 * 1024 });
    const cp = mgr.createFromFileEdit([smallFile, largeFile], 0);

    expect(cp!.files).toHaveLength(1);
    expect(cp!.files[0].path).toBe(smallFile);
  });

  it("creates checkpoints for multiple files", () => {
    const f1 = join(tmpDir, "a.ts");
    const f2 = join(tmpDir, "b.ts");
    writeFileSync(f1, "a content", "utf-8");
    writeFileSync(f2, "b content", "utf-8");

    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir });
    const cp = mgr.createFromFileEdit([f1, f2], 0);

    expect(cp!.files).toHaveLength(2);
  });

  it("get returns checkpoint by id", () => {
    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir });
    const created = mgr.createSessionStart(0);
    const loaded = mgr.get(created!.id);
    expect(loaded).not.toBeNull();
    expect(loaded!.id).toBe(created!.id);
  });

  it("listAll returns checkpoints from all sessions", () => {
    const mgr1 = new CheckpointManager({ sessionId: "s1", checkpointDir });
    const mgr2 = new CheckpointManager({ sessionId: "s2", checkpointDir });
    mgr1.createSessionStart(0);
    mgr2.createSessionStart(0);
    mgr2.createFromPrompt("test", 1);

    const all = mgr1.listAll();
    expect(all).toHaveLength(3);
  });

  it("clean removes expired checkpoints", () => {
    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir });
    // Create via store to set custom timestamp
    const store = new CheckpointStore({ checkpointDir });
    store.save({
      id: "cp-old",
      sessionId: "s1",
      timestamp: Date.now() - 31 * 24 * 60 * 60 * 1000,
      type: "session_start",
      files: [],
      conversationIndex: 0,
    });
    mgr.createSessionStart(0);

    const removed = mgr.clean();
    expect(removed).toBe(1);
  });

  it("default description is set based on type", () => {
    const mgr = new CheckpointManager({ sessionId: "s1", checkpointDir });
    mgr.createSessionStart(0);
    const list = mgr.list();
    expect(list[0].description).toBe("Session start");
  });

  it("isolates session deletes, resumes counter, deletes new files on rewind, and preserves binary/mode", () => {
    const store = new CheckpointStore({ checkpointDir });
    const mgr1 = new CheckpointManager({ sessionId: "s1", checkpointDir, workspaceRoot: tmpDir });
    const mgr2 = new CheckpointManager({ sessionId: "s2", checkpointDir, workspaceRoot: tmpDir });
    mgr1.createSessionStart(0);
    mgr2.createSessionStart(0);

    // Deleting s1/cp-001 must NOT remove s2/cp-001 from the index
    expect(store.delete("s1", "cp-001")).toBe(true);
    expect(mgr2.list().map((c) => c.id)).toContain("cp-001");

    // Resuming s2 continues at cp-002 instead of colliding on cp-001
    const mgr2Resumed = new CheckpointManager({ sessionId: "s2", checkpointDir, workspaceRoot: tmpDir });
    expect(mgr2Resumed.createFromPrompt("next", 1)!.id).toBe("cp-002");

    // Pre-edit snapshot of a non-existent file deletes it on rewind
    const newFile = join(tmpDir, "created.txt");
    const preSnap = mgr2Resumed.snapshotFile(newFile)!;
    expect(preSnap.existed).toBe(false);
    writeFileSync(newFile, "new content");
    const cpNew = mgr2Resumed.createFromFileEdit([newFile], 2, "create file", [preSnap])!;

    // Binary file snapshot preserves exact bytes
    const binFile = join(tmpDir, "data.bin");
    const origBytes = Buffer.from([0x00, 0xff, 0x10, 0x80]);
    writeFileSync(binFile, origBytes);
    const cpBin = mgr2Resumed.createFromFileEdit([binFile], 3, "edit bin")!;
    writeFileSync(binFile, Buffer.from([0x01, 0x02]));

    // Rewinding to cpNew rolls back BOTH cpBin and cpNew
    const res = mgr2Resumed.restore(cpNew.id, "code+conversation")!;
    expect(existsSync(newFile)).toBe(false);
    expect(res.filesRemoved).toContain(newFile);
    expect(readFileSync(binFile).equals(origBytes)).toBe(true);
    expect(cpBin.files[0]!.encoding).toBe("base64");

    // summarize_from returns slice metadata
    const sumRes = mgr2Resumed.restore(cpNew.id, "summarize_from")!;
    expect(sumRes.summarizeRange).toEqual({ mode: "from", boundaryIndex: 2 });
  });

  it("preserves executable file mode (0o755) on restore and retains mode on legacy snapshots", async () => {
    const { chmodSync, statSync } = await import("node:fs");
    const binDir = join(tmpDir, "bin");
    mkdirSync(binDir, { recursive: true });
    const scriptPath = join(binDir, "dag.js");
    writeFileSync(scriptPath, "#!/usr/bin/env node\nconsole.log('v1');\n", "utf-8");
    chmodSync(scriptPath, 0o755);

    const mgr = new CheckpointManager({ sessionId: "s-mode", checkpointDir, workspaceRoot: tmpDir });
    const cp = mgr.createFromFileEdit([scriptPath], 1, "edit script")!;
    expect(cp.files[0]!.mode).toBe(0o755);

    // Mutate content and strip executable bit
    writeFileSync(scriptPath, "#!/usr/bin/env node\nconsole.log('v2');\n", "utf-8");
    chmodSync(scriptPath, 0o644);
    expect(statSync(scriptPath).mode & 0o777).toBe(0o644);

    const restored = mgr.restore(cp.id, "code")!;
    expect(restored.errors).toBeUndefined();
    expect(readFileSync(scriptPath, "utf-8")).toContain("v1");
    expect(statSync(scriptPath).mode & 0o777).toBe(0o755);

    // Legacy snapshot without mode should preserve existing executable mode instead of stripping +x
    const store = new CheckpointStore({ checkpointDir });
    store.save({
      id: "cp-legacy",
      sessionId: "s-mode",
      timestamp: Date.now(),
      type: "file_edit",
      files: [{ path: scriptPath, content: "#!/usr/bin/env node\nconsole.log('legacy');\n", hash: "abc" }],
      conversationIndex: 2,
    });
    const legacyRes = mgr.restore("cp-legacy", "code")!;
    expect(legacyRes.errors).toBeUndefined();
    expect(readFileSync(scriptPath, "utf-8")).toContain("legacy");
    expect(statSync(scriptPath).mode & 0o777).toBe(0o755);
  });

  it("blocks path traversal, ancestor symlink escapes, and file symlink escapes on restore", async () => {
    const { symlinkSync } = await import("node:fs");
    const wsDir = join(tmpDir, "workspace");
    const outsideDir = join(tmpDir, "outside");
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const outsideSecret = join(outsideDir, "secret.txt");
    writeFileSync(outsideSecret, "DO NOT TOUCH", "utf-8");

    // Ancestor symlink inside workspace pointing outside
    const escapeLink = join(wsDir, "escape");
    symlinkSync(outsideDir, escapeLink);

    // File symlink inside workspace pointing to outside secret
    const fileLink = join(wsDir, "link.txt");
    symlinkSync(outsideSecret, fileLink);

    const store = new CheckpointStore({ checkpointDir });
    store.save({
      id: "cp-evil",
      sessionId: "s-sec",
      timestamp: Date.now(),
      type: "file_edit",
      files: [
        { path: join(wsDir, "..", "outside", "traversal.txt"), content: "pwned", hash: "1" },
        { path: join(wsDir, "escape", "via-dir.txt"), content: "pwned", hash: "2" },
        { path: join(wsDir, "escape", "newsub", "via-nested.txt"), content: "pwned", hash: "3" },
        { path: fileLink, content: "pwned", hash: "4" },
      ],
      conversationIndex: 0,
    });

    const mgr = new CheckpointManager({ sessionId: "s-sec", checkpointDir, workspaceRoot: wsDir });
    // Defense-in-depth: snapshotFile and createFromFileEdit also refuse out-of-workspace paths & escaping symlinks
    expect(mgr.snapshotFile(outsideSecret)).toBeNull();
    expect(mgr.snapshotFile(join(wsDir, "escape", "secret.txt"))).toBeNull();
    expect(mgr.snapshotFile(fileLink)).toBeNull();
    expect(mgr.createFromFileEdit([outsideSecret, join(wsDir, "escape", "secret.txt")], 0)).toBeNull();

    const res = mgr.restore("cp-evil", "code")!;
    expect(res.filesRestored).toHaveLength(0);
    expect(res.errors).toHaveLength(4);
    expect(existsSync(join(outsideDir, "traversal.txt"))).toBe(false);
    expect(existsSync(join(outsideDir, "via-dir.txt"))).toBe(false);
    expect(existsSync(join(outsideDir, "newsub"))).toBe(false);
    expect(readFileSync(outsideSecret, "utf-8")).toBe("DO NOT TOUCH");
  });

  it("cleans up dangling symlinks on existed:false and refuses removing directories", async () => {
    const { symlinkSync, lstatSync } = await import("node:fs");
    const wsDir = join(tmpDir, "ws-cleanup");
    mkdirSync(wsDir, { recursive: true });

    const danglingPath = join(wsDir, "dangling.txt");
    const dirTargetPath = join(wsDir, "turned-into-dir");
    const mgr = new CheckpointManager({ sessionId: "s-clean", checkpointDir, workspaceRoot: wsDir });

    const snapDangling = mgr.snapshotFile(danglingPath)!;
    const snapDir = mgr.snapshotFile(dirTargetPath)!;
    expect(snapDangling.existed).toBe(false);
    expect(snapDir.existed).toBe(false);

    // Create dangling symlink pointing inside workspace, and create a directory at dirTargetPath
    symlinkSync(join(wsDir, "does-not-exist"), danglingPath);
    mkdirSync(dirTargetPath);

    const cp = mgr.createFromFileEdit([danglingPath, dirTargetPath], 1, "new items", [snapDangling, snapDir])!;
    const res = mgr.restore(cp.id, "code")!;

    expect(res.filesRemoved).toContain(danglingPath);
    expect(() => lstatSync(danglingPath)).toThrow();
    expect(existsSync(dirTargetPath)).toBe(true);
    expect(res.errors?.some((e) => e.path === dirTargetPath && e.error.includes("directory"))).toBe(true);
  });

  it("deduplicates filePaths and resolves relative paths against workspaceRoot", () => {
    const wsDir = join(tmpDir, "ws-rel");
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, "a.txt"), "v1", "utf-8");

    const mgr = new CheckpointManager({ sessionId: "s-rel", checkpointDir, workspaceRoot: wsDir });
    const cp = mgr.createFromFileEdit(["a.txt", "./a.txt"], 1)!;
    expect(cp.files).toHaveLength(1);

    writeFileSync(join(wsDir, "a.txt"), "v2", "utf-8");
    const res = mgr.restore(cp.id, "code")!;
    expect(res.filesRestored).toEqual(["a.txt"]);
    expect(readFileSync(join(wsDir, "a.txt"), "utf-8")).toBe("v1");
  });

  it("gitCheckpoint handles non-git dir, missing dir, repo with no commits, and valid commits/stashes", async () => {
    const { execFileSync } = await import("node:child_process");

    // 1. Non-existent workspace directory
    const missingMgr = new CheckpointManager({
      sessionId: "s-git-missing",
      checkpointDir,
      workspaceRoot: join(tmpDir, "does-not-exist"),
    });
    const missingRes = await missingMgr.gitCheckpoint("stash");
    expect(missingRes.success).toBe(false);
    expect(missingRes.output).toMatch(/does not exist/i);

    // 2. Non-git directory
    const nonGitDir = join(tmpDir, "not-a-repo");
    mkdirSync(nonGitDir, { recursive: true });
    const nonGitMgr = new CheckpointManager({
      sessionId: "s-nongit",
      checkpointDir,
      workspaceRoot: nonGitDir,
    });
    const nonGitRes = await nonGitMgr.gitCheckpoint("stash");
    expect(nonGitRes.success).toBe(false);
    expect(nonGitRes.output).toMatch(/Not a git repository/i);
    // Counter should not have been consumed by failed pre-check
    expect(nonGitMgr.createSessionStart(0)!.id).toBe("cp-001");

    // 3. Git repo with NO commits yet
    const repoDir = join(tmpDir, "fresh-repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    writeFileSync(join(repoDir, "file.txt"), "hello", "utf-8");

    const repoMgr = new CheckpointManager({
      sessionId: "s-git",
      checkpointDir,
      workspaceRoot: repoDir,
    });
    const stashNoCommits = await repoMgr.gitCheckpoint("stash");
    expect(stashNoCommits.success).toBe(false);
    expect(stashNoCommits.output).toMatch(/no commits yet/i);

    // Commit works even on unborn HEAD
    const commitRes = await repoMgr.gitCheckpoint("commit", "initial");
    expect(commitRes.success).toBe(true);

    // Now stash works including untracked files
    writeFileSync(join(repoDir, "untracked.txt"), "new file", "utf-8");
    const stashRes = await repoMgr.gitCheckpoint("stash", "save untracked");
    expect(stashRes.success).toBe(true);
    expect(existsSync(join(repoDir, "untracked.txt"))).toBe(false);
  });
});
