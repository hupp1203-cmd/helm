// packages/prompt/src/prompt-loader.test.ts

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PromptLoader } from "./prompt-loader.js";

describe("prompt-loader", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "helm-prompt-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe("loadTemplate", () => {
    it("loads template from project-level .helm/prompts/", () => {
      const promptsDir = join(tempDir, ".helm", "prompts");
      mkdirSync(promptsDir, { recursive: true });
      writeFileSync(join(promptsDir, "default.tpl"), "Project template {{agent_name}}");

      const loader = new PromptLoader({ projectRoot: tempDir });
      const result = loader.loadTemplate("default");

      expect(result).toBe("Project template {{agent_name}}");
    });

    it("loads template from global-level ~/.helm/prompts/", () => {
      const globalDir = join(tempDir, "global", ".helm", "prompts");
      mkdirSync(globalDir, { recursive: true });
      writeFileSync(join(globalDir, "default.tpl"), "Global template");

      const loader = new PromptLoader({
        projectRoot: join(tempDir, "nonexistent"),
        homeDir: join(tempDir, "global"),
      });
      const result = loader.loadTemplate("default");

      expect(result).toBe("Global template");
    });

    it("project-level overrides global-level", () => {
      const projectDir = join(tempDir, ".helm", "prompts");
      const globalDir = join(tempDir, "global", ".helm", "prompts");
      mkdirSync(projectDir, { recursive: true });
      mkdirSync(globalDir, { recursive: true });
      writeFileSync(join(projectDir, "default.tpl"), "Project");
      writeFileSync(join(globalDir, "default.tpl"), "Global");

      const loader = new PromptLoader({
        projectRoot: tempDir,
        homeDir: join(tempDir, "global"),
      });
      const result = loader.loadTemplate("default");

      expect(result).toBe("Project");
    });

    it("returns null when template not found", () => {
      const loader = new PromptLoader({
        projectRoot: join(tempDir, "nonexistent"),
        homeDir: join(tempDir, "nonexistent"),
      });
      const result = loader.loadTemplate("default");

      expect(result).toBeNull();
    });

    it("tries provider-specific template first", () => {
      const promptsDir = join(tempDir, ".helm", "prompts");
      mkdirSync(promptsDir, { recursive: true });
      writeFileSync(join(promptsDir, "deepseek.tpl"), "DeepSeek template");
      writeFileSync(join(promptsDir, "default.tpl"), "Default template");

      const loader = new PromptLoader({
        projectRoot: tempDir,
        providerName: "deepseek",
      });
      const result = loader.loadTemplate("default");

      expect(result).toBe("DeepSeek template");
    });

    it("falls back to default when provider template not found", () => {
      const promptsDir = join(tempDir, ".helm", "prompts");
      mkdirSync(promptsDir, { recursive: true });
      writeFileSync(join(promptsDir, "default.tpl"), "Default template");

      const loader = new PromptLoader({
        projectRoot: tempDir,
        providerName: "deepseek",
      });
      const result = loader.loadTemplate("default");

      expect(result).toBe("Default template");
    });

    it("does not fall back to provider template when an explicit template name is missing", () => {
      const promptsDir = join(tempDir, ".helm", "prompts");
      mkdirSync(promptsDir, { recursive: true });
      writeFileSync(join(promptsDir, "deepseek.tpl"), "DeepSeek template");

      const loader = new PromptLoader({
        projectRoot: tempDir,
        homeDir: join(tempDir, "empty-home"),
        providerName: "deepseek",
      });
      expect(loader.loadTemplate("concise")).toBeNull();
      expect(loader.loadTemplate("nonexistent")).toBeNull();
    });

    it("appends .tpl extension if missing", () => {
      const promptsDir = join(tempDir, ".helm", "prompts");
      mkdirSync(promptsDir, { recursive: true });
      writeFileSync(join(promptsDir, "coding.tpl"), "Coding template");

      const loader = new PromptLoader({ projectRoot: tempDir });
      const result = loader.loadTemplate("coding");

      expect(result).toBe("Coding template");
    });

    it("blocks path traversal, null bytes, invalid names, and symlink escapes", () => {
      const promptsDir = join(tempDir, ".helm", "prompts");
      mkdirSync(promptsDir, { recursive: true });
      const secretPath = join(tempDir, "secret.tpl");
      writeFileSync(secretPath, "TOP SECRET");
      writeFileSync(join(promptsDir, "default.tpl"), "Safe default");
      symlinkSync(secretPath, join(promptsDir, "escape.tpl"));

      const loader = new PromptLoader({
        projectRoot: tempDir,
        homeDir: join(tempDir, "empty-home"),
        providerName: "../../secret",
      });

      expect(loader.loadTemplate("../../secret")).toBeNull();
      expect(loader.loadTemplate("sub/../../../secret")).toBeNull();
      expect(loader.loadTemplate(secretPath)).toBeNull();
      expect(loader.loadTemplate("..\\..\\secret")).toBeNull();
      expect(loader.loadTemplate("default\0.tpl")).toBeNull();
      expect(loader.loadTemplate("")).toBeNull();
      expect(loader.loadTemplate("   ")).toBeNull();
      expect(loader.loadTemplate(".tpl")).toBeNull();
      expect(loader.loadTemplate(".")).toBeNull();
      expect(loader.loadTemplate("..")).toBeNull();
      // Symlink escaping .helm/prompts/ is rejected
      expect(loader.loadTemplate("escape")).toBeNull();
      // Malicious providerName safely falls back to default.tpl
      expect(loader.loadTemplate("default")).toBe("Safe default");
    });

    it("ignores directory named like a template and falls back cleanly", () => {
      const projectDir = join(tempDir, ".helm", "prompts");
      const globalDir = join(tempDir, "global", ".helm", "prompts");
      mkdirSync(join(projectDir, "default.tpl"), { recursive: true });
      mkdirSync(globalDir, { recursive: true });
      writeFileSync(join(globalDir, "default.tpl"), "Global fallback");

      const loader = new PromptLoader({
        projectRoot: tempDir,
        homeDir: join(tempDir, "global"),
      });

      expect(loader.loadTemplate("default")).toBe("Global fallback");
    });

    it("loadTemplateFile returns null on missing, directory, empty, or null-byte paths", () => {
      const filePath = join(tempDir, "custom.tpl");
      writeFileSync(filePath, "Custom content");
      const loader = new PromptLoader({ projectRoot: tempDir });

      expect(loader.loadTemplateFile(filePath)).toBe("Custom content");
      expect(loader.loadTemplateFile(tempDir)).toBeNull();
      expect(loader.loadTemplateFile(join(tempDir, "nope.tpl"))).toBeNull();
      expect(loader.loadTemplateFile("")).toBeNull();
      expect(loader.loadTemplateFile(`${filePath}\0bad`)).toBeNull();
    });
  });

  describe("loadOutputStyle", () => {
    it("loads style from global ~/.helm/output-styles/", () => {
      const stylesDir = join(tempDir, "global", ".helm", "output-styles");
      mkdirSync(stylesDir, { recursive: true });
      writeFileSync(join(stylesDir, "concise.md"), "---\nname: Concise\nkeep-coding-instructions: true\n---\nBe brief.");

      const loader = new PromptLoader({
        projectRoot: join(tempDir, "nonexistent"),
        homeDir: join(tempDir, "global"),
      });
      const result = loader.loadOutputStyle("concise");

      expect(result).not.toBeNull();
      expect(result!.body).toBe("Be brief.");
      expect(result!.keepCodingInstructions).toBe(true);
    });

    it("project-level output style overrides global-level deterministically", () => {
      const projectStyles = join(tempDir, ".helm", "output-styles");
      const globalStyles = join(tempDir, "global", ".helm", "output-styles");
      mkdirSync(projectStyles, { recursive: true });
      mkdirSync(globalStyles, { recursive: true });
      writeFileSync(join(projectStyles, "custom.md"), "Project style");
      writeFileSync(join(globalStyles, "custom.md"), "Global style");

      const loader = new PromptLoader({
        projectRoot: tempDir,
        homeDir: join(tempDir, "global"),
      });
      expect(loader.loadOutputStyle("custom")?.body).toBe("Project style");
    });

    it("parses front-matter correctly", () => {
      const stylesDir = join(tempDir, ".helm", "output-styles");
      mkdirSync(stylesDir, { recursive: true });
      writeFileSync(
        join(stylesDir, "detailed.md"),
        "---\nname: Detailed\nkeep-coding-instructions: false\n---\nExplain everything in detail.",
      );

      const loader = new PromptLoader({ projectRoot: tempDir });
      const result = loader.loadOutputStyle("detailed");

      expect(result).not.toBeNull();
      expect(result!.body).toBe("Explain everything in detail.");
      expect(result!.keepCodingInstructions).toBe(false);
    });

    it("handles BOM, CRLF, quoted YAML values, inline comments, empty/unclosed front-matter, and body horizontal rules", () => {
      const stylesDir = join(tempDir, ".helm", "output-styles");
      mkdirSync(stylesDir, { recursive: true });

      writeFileSync(
        join(stylesDir, "rich.md"),
        '\uFEFF---\r\n# comment\r\nname: "Rich Style"\r\ndescription: \'Use #1 format\'\r\nkeep-coding-instructions: "false" # turn off\r\n---\r\nLine 1\r\n---\r\nLine 2\r\n',
      );
      writeFileSync(join(stylesDir, "empty-fm.md"), "---\n---\nJust body");
      writeFileSync(join(stylesDir, "unclosed-fm.md"), "---\nname: Unclosed\nBody text");
      writeFileSync(join(stylesDir, "hr-only.md"), "Part 1\n---\nPart 2\n---\nPart 3");

      const loader = new PromptLoader({ projectRoot: tempDir });

      const rich = loader.loadOutputStyle("rich");
      expect(rich).toEqual({
        name: "Rich Style",
        description: "Use #1 format",
        keepCodingInstructions: false,
        body: "Line 1\n---\nLine 2",
      });

      const emptyFm = loader.loadOutputStyle("empty-fm");
      expect(emptyFm).toEqual({ body: "Just body", keepCodingInstructions: true });

      const unclosedFm = loader.loadOutputStyle("unclosed-fm");
      expect(unclosedFm).toEqual({
        body: "---\nname: Unclosed\nBody text",
        keepCodingInstructions: true,
      });

      const hrOnly = loader.loadOutputStyle("hr-only");
      expect(hrOnly).toEqual({
        body: "Part 1\n---\nPart 2\n---\nPart 3",
        keepCodingInstructions: true,
      });
    });

    it("blocks path traversal, null bytes, and symlink escapes on output styles", () => {
      const stylesDir = join(tempDir, ".helm", "output-styles");
      mkdirSync(stylesDir, { recursive: true });
      const outside = join(tempDir, "outside.md");
      writeFileSync(outside, "SECRET STYLE");
      symlinkSync(outside, join(stylesDir, "link.md"));
      mkdirSync(join(stylesDir, "asdir.md"), { recursive: true });

      const loader = new PromptLoader({
        projectRoot: tempDir,
        homeDir: join(tempDir, "empty-home"),
      });

      expect(loader.loadOutputStyle("../../outside")).toBeNull();
      expect(loader.loadOutputStyle(outside)).toBeNull();
      expect(loader.loadOutputStyle("..\\outside")).toBeNull();
      expect(loader.loadOutputStyle("style\0.md")).toBeNull();
      expect(loader.loadOutputStyle("")).toBeNull();
      expect(loader.loadOutputStyle(".md")).toBeNull();
      expect(loader.loadOutputStyle("link")).toBeNull();
      expect(loader.loadOutputStyle("asdir")).toBeNull();
    });

    it("handles missing front-matter", () => {
      const stylesDir = join(tempDir, ".helm", "output-styles");
      mkdirSync(stylesDir, { recursive: true });
      writeFileSync(join(stylesDir, "plain.md"), "Just the body content.");

      const loader = new PromptLoader({ projectRoot: tempDir });
      const result = loader.loadOutputStyle("plain");

      expect(result).not.toBeNull();
      expect(result!.body).toBe("Just the body content.");
      expect(result!.keepCodingInstructions).toBe(true);
    });

    it("returns null when style not found", () => {
      const loader = new PromptLoader({
        projectRoot: join(tempDir, "nonexistent"),
        homeDir: join(tempDir, "nonexistent"),
      });
      expect(loader.loadOutputStyle("missing")).toBeNull();
    });
  });

  describe("loadVarsFile", () => {
    it("loads vars.json from project-level as a null-prototype record", () => {
      const promptsDir = join(tempDir, ".helm", "prompts");
      mkdirSync(promptsDir, { recursive: true });
      writeFileSync(join(promptsDir, "vars.json"), '\uFEFF{"project":"helm","lang":"ts"}');

      const loader = new PromptLoader({
        projectRoot: tempDir,
        homeDir: join(tempDir, "empty-home"),
      });
      const result = loader.loadVarsFile();

      expect(result).toEqual({ project: "helm", lang: "ts" });
      expect(Object.getPrototypeOf(result)).toBeNull();
    });

    it("merges global and project vars.json deterministically (project overrides global)", () => {
      const projectDir = join(tempDir, ".helm", "prompts");
      const globalDir = join(tempDir, "global", ".helm", "prompts");
      mkdirSync(projectDir, { recursive: true });
      mkdirSync(globalDir, { recursive: true });
      writeFileSync(join(globalDir, "vars.json"), '{"shared":"global","onlyGlobal":"g"}');
      writeFileSync(join(projectDir, "vars.json"), '{"shared":"project","onlyProject":"p"}');

      const loader = new PromptLoader({
        projectRoot: tempDir,
        homeDir: join(tempDir, "global"),
      });
      expect(loader.loadVarsFile()).toEqual({
        shared: "project",
        onlyGlobal: "g",
        onlyProject: "p",
      });
    });

    it("skips non-string values and prototype-pollution keys and blocks symlink escape", () => {
      const promptsDir = join(tempDir, ".helm", "prompts");
      mkdirSync(promptsDir, { recursive: true });
      writeFileSync(
        join(promptsDir, "vars.json"),
        '{"name":"helm","count":42,"flag":true,"__proto__":"bad","constructor":"bad","prototype":"bad","":"bad"}',
      );

      const loader = new PromptLoader({
        projectRoot: tempDir,
        homeDir: join(tempDir, "empty-home"),
      });
      const result = loader.loadVarsFile();

      expect(result).toEqual({ name: "helm" });
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();

      // Symlink vars.json pointing outside .helm/prompts is rejected
      const outsideVars = join(tempDir, "outside-vars.json");
      writeFileSync(outsideVars, '{"leaked":"yes"}');
      const linkProject = join(tempDir, "link-proj");
      const linkPrompts = join(linkProject, ".helm", "prompts");
      mkdirSync(linkPrompts, { recursive: true });
      symlinkSync(outsideVars, join(linkPrompts, "vars.json"));

      const linkLoader = new PromptLoader({
        projectRoot: linkProject,
        homeDir: join(tempDir, "empty-home"),
      });
      expect(linkLoader.loadVarsFile()).toBeNull();
    });

    it("returns null when file missing", () => {
      const loader = new PromptLoader({
        projectRoot: join(tempDir, "nonexistent"),
        homeDir: join(tempDir, "nonexistent"),
      });
      expect(loader.loadVarsFile()).toBeNull();
    });

    it("returns null on invalid JSON", () => {
      const promptsDir = join(tempDir, ".helm", "prompts");
      mkdirSync(promptsDir, { recursive: true });
      writeFileSync(join(promptsDir, "vars.json"), "not json");

      const loader = new PromptLoader({
        projectRoot: tempDir,
        homeDir: join(tempDir, "empty-home"),
      });
      expect(loader.loadVarsFile()).toBeNull();
    });
  });
});
