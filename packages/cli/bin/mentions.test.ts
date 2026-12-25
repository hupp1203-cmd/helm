import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkspaceGuard } from "@helm/runtime";
import { expandFileMentions } from "../src/mentions.js";

describe("expandFileMentions", () => {
  it("expands @file, @file:start-end, and @dir/ while ignoring emails and blocking escapes", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-mentions-test-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "a.ts"), "L1\nL2\nL3\nL4\n", "utf-8");
      writeFileSync(join(dir, "src", "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));
      const guard = new WorkspaceGuard(dir);

      const res = expandFileMentions(
        "Email user@example.com about @src/a.ts:2-3 and @src/ plus @src/bin.dat and @../secret.txt",
        guard,
      );

      expect(res.attachments.map((a) => a.ref)).toEqual(["src/a.ts:2-3", "src/"]);
      expect(res.expandedPrompt).toContain('<attached_file path="src/a.ts" lines="2-3">\nL2\nL3\n</attached_file>');
      expect(res.expandedPrompt).toContain('a.ts');
      expect(res.expandedPrompt).not.toContain('<attached_file path="example.com"');
      expect(res.warnings.some((w) => w.includes("bin.dat") && w.includes("binary"))).toBe(true);
      expect(res.warnings.some((w) => w.includes("secret.txt"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
