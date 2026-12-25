import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadUserSkills, loadSkillFile, parseSkillFrontmatter } from "./loader.js";

const FIXTURES = resolve(import.meta.dirname, "../fixtures");

describe("parseSkillFrontmatter", () => {
  it("parses YAML frontmatter with CRLF, BOM, quotes, comments, and colons in values", () => {
    const raw =
      "\uFEFF---\r\n" +
      "# comment\r\n" +
      'name: "code-review"\r\n' +
      "description: 'Review code: focus on bugs'\r\n" +
      "---\r\n" +
      "\r\n" +
      "Please review: $ARGUMENTS\r\n";

    const parsed = parseSkillFrontmatter(raw);
    expect(parsed.frontmatter.name).toBe("code-review");
    expect(parsed.frontmatter.description).toBe("Review code: focus on bugs");
    expect(parsed.body).toBe("Please review: $ARGUMENTS\n");
  });

  it("treats unclosed frontmatter fence as plain body", () => {
    const raw = "---\nname: broken\nno closing fence";
    const parsed = parseSkillFrontmatter(raw);
    expect(parsed.frontmatter).toEqual({});
    expect(parsed.body).toBe(raw);
  });
});

describe("loadSkillFile", () => {
  it("loads a valid skill file", async () => {
    const entry = await loadSkillFile(resolve(FIXTURES, "user-skills/analyze.js"));
    expect(entry.result.status).toBe("loaded");
    expect(entry.skill).toBeDefined();
    expect(entry.skill!.name).toBe("analyze");
    expect(entry.skill!.description).toBe("Analyze current conversation");
  });

  it("returns error for nonexistent file", async () => {
    const entry = await loadSkillFile("/nonexistent/skill.js");
    expect(entry.result.status).toBe("failed");
    expect(entry.result.error).toBeDefined();
  });

  it("returns errors for invalid JS skill files (missing handler, missing/whitespace name, non-object export)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-skill-loader-"));
    try {
      const noHandler = join(dir, "no-handler.mjs");
      writeFileSync(noHandler, 'export default { name: "bad", description: "missing handler" };\n', "utf-8");
      const r1 = await loadSkillFile(noHandler);
      expect(r1.result.status).toBe("failed");
      expect(r1.result.error).toContain("handler");

      const badName = join(dir, "bad-name.mjs");
      writeFileSync(badName, 'export default { name: "has space", handler: async () => "ok" };\n', "utf-8");
      const r2 = await loadSkillFile(badName);
      expect(r2.result.status).toBe("failed");
      expect(r2.result.error).toContain("whitespace");

      const nonObj = join(dir, "non-obj.mjs");
      writeFileSync(nonObj, "export default 42;\n", "utf-8");
      const r3 = await loadSkillFile(nonObj);
      expect(r3.result.status).toBe("failed");
      expect(r3.result.error).toContain("object");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads markdown skill with YAML frontmatter and safely substitutes $ARGUMENTS / {{input}}", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-skill-md-"));
    try {
      const mdPath = join(dir, "review.md");
      writeFileSync(
        mdPath,
        "---\nname: /review-diff\ndescription: Review staged changes\n---\nInspect this input: $ARGUMENTS\n",
        "utf-8",
      );

      const entry = await loadSkillFile(mdPath);
      expect(entry.result.status).toBe("loaded");
      expect(entry.skill?.name).toBe("review-diff");
      expect(entry.skill?.description).toBe("Review staged changes");

      // Input containing `$&` and `{{input}}` must be substituted literally without $-pattern corruption
      const out = await entry.skill!.handler("cost is $100 and $& and {{input}}", {
        tools: new Map(),
        messages: [],
        addMessage: () => {},
        runId: "t",
      });
      expect(out).toBe("Inspect this input: cost is $100 and $& and {{input}}");

      // Markdown file without frontmatter uses filename as skill name and appends input
      const plainMd = join(dir, "summarize.md");
      writeFileSync(plainMd, "Summarize concisely.", "utf-8");
      const plainEntry = await loadSkillFile(plainMd);
      expect(plainEntry.result.status).toBe("loaded");
      expect(plainEntry.skill?.name).toBe("summarize");
      const plainOut = await plainEntry.skill!.handler("this file", {
        tools: new Map(),
        messages: [],
        addMessage: () => {},
        runId: "t",
      });
      expect(plainOut).toBe("Summarize concisely.\n\nthis file");

      // Empty markdown body fails cleanly
      const emptyMd = join(dir, "empty.md");
      writeFileSync(emptyMd, "---\nname: empty\n---\n   \n", "utf-8");
      const emptyEntry = await loadSkillFile(emptyMd);
      expect(emptyEntry.result.status).toBe("failed");
      expect(emptyEntry.result.error).toContain("empty");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("loadUserSkills", () => {
  it("loads skills from a directory", async () => {
    const entries = await loadUserSkills([resolve(FIXTURES, "user-skills")]);
    expect(entries.length).toBeGreaterThan(0);
    const analyze = entries.find((e) => e.skill?.name === "analyze");
    expect(analyze).toBeDefined();
    expect(analyze!.skill!.name).toBe("analyze");
  });

  it("does not crash for nonexistent extra directory", async () => {
    const entries = await loadUserSkills(["/nonexistent/dir"]);
    for (const entry of entries) {
      expect(entry.result.skillName).not.toContain("nonexistent");
    }
  });

  it("skips README.md, hidden files, and .d.ts files, and loads in deterministic sorted order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-skill-scan-"));
    try {
      writeFileSync(join(dir, "README.md"), "# Not a skill\n", "utf-8");
      writeFileSync(join(dir, ".hidden.md"), "Hidden skill", "utf-8");
      writeFileSync(join(dir, "types.d.ts"), "export type X = string;\n", "utf-8");
      writeFileSync(join(dir, "zeta.md"), "Zeta body", "utf-8");
      writeFileSync(join(dir, "alpha.md"), "Alpha body", "utf-8");

      const entries = await loadUserSkills([dir]);
      const fromDir = entries.filter((e) => e.skill && ["alpha", "zeta"].includes(e.skill.name));
      expect(fromDir.map((e) => e.skill!.name)).toEqual(["alpha", "zeta"]);
      expect(entries.some((e) => e.result.skillName.toLowerCase() === "readme.md")).toBe(false);
      expect(entries.some((e) => e.result.skillName === "types.d.ts")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skill handler works after loading", async () => {
    const entries = await loadUserSkills([resolve(FIXTURES, "user-skills")]);
    const analyze = entries.find((e) => e.skill?.name === "analyze");
    expect(analyze).toBeDefined();

    const result = await analyze!.skill!.handler("test input", {
      tools: new Map(),
      messages: [{ role: "user", content: "hello" }],
      addMessage: () => {},
      runId: "test",
    });
    expect(result).toContain("1 messages");
    expect(result).toContain("test input");
  });
});
