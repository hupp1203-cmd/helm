import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionStore } from "../src/session-store.js";

describe("SessionStore", () => {
  it("saves, loads by exact id or unique prefix, lists, exports markdown, and deletes", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-session-test-"));
    try {
      const store = new SessionStore(dir);
      store.save({
        id: "sess-abc-123",
        title: "Fix auth bug",
        workspaceRoot: "/tmp/ws-a",
        provider: "deepseek",
        model: "deepseek-v4-flash",
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T01:00:00.000Z",
        turnCount: 2,
        costUsd: 0.00123,
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "Help me" },
          { role: "assistant", content: "Sure!" },
        ],
      });
      store.save({
        id: "sess-xyz-456",
        title: "Add tests",
        workspaceRoot: "/tmp/ws-b",
        provider: "ollama",
        model: "qwen2.5-coder",
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T02:00:00.000Z",
        turnCount: 1,
        costUsd: 0,
        messages: [{ role: "user", content: "Test" }],
      });

      expect(store.list()).toHaveLength(2);
      expect(store.latest()?.id).toBe("sess-xyz-456");
      expect(store.latest("/tmp/ws-a")?.id).toBe("sess-abc-123");
      expect(store.load("sess-abc")?.title).toBe("Fix auth bug");
      expect(() => store.load("sess-")).toThrow(/Ambiguous/);
      expect(store.load("../etc/passwd")).toBeNull();

      const loaded = store.load("sess-abc-123")!;
      const md = store.formatMarkdown(loaded);
      expect(md).toContain("# Fix auth bug");
      expect(md).toContain("## User");
      expect(md).toContain("Help me");
      expect(md).not.toContain("sys");

      expect(store.remove("sess-abc")).toBe(true);
      expect(store.load("sess-abc-123")).toBeNull();
      expect(store.list()).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
