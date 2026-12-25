// packages/prompt/src/prompt-builder.test.ts

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PromptBuilder, buildDefaultPrompt } from "./prompt-builder.js";
import { DEFAULT_TEMPLATE, CONCISE_TEMPLATE } from "./default-prompt.js";
import { VariableSource } from "./types.js";

describe("prompt-builder", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "helm-builder-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe("PromptBuilder", () => {
    it("builds a prompt with default template", () => {
      const prompt = PromptBuilder.create()
        .registerBuiltins({
          agentName: "Helm",
          providerName: "deepseek",
          toolCount: 5,
        })
        .build();

      expect(prompt.content).toContain("Helm");
      expect(prompt.content).toContain("deepseek");
      expect(prompt.content).toContain("5");
      expect(prompt.templateName).toBe("default");
    });

    it("applies system prompt override", () => {
      const prompt = PromptBuilder.create()
        .registerBuiltins({ agentName: "Helm" })
        .setSystemPromptOverride("Custom system prompt")
        .build();

      expect(prompt.content).toBe("Custom system prompt");
      expect(prompt.templateName).toBe("override");
    });

    it("applies append text", () => {
      const prompt = PromptBuilder.create()
        .registerBuiltins({ agentName: "Helm" })
        .append("Always respond in Chinese")
        .build();

      expect(prompt.content).toContain("Always respond in Chinese");
      expect(prompt.layers.append).toBe("Always respond in Chinese");
    });

    it("applies output style body", () => {
      const prompt = PromptBuilder.create({
        projectRoot: tempDir,
        homeDir: join(tempDir, "empty-home"),
      })
        .registerBuiltins({ agentName: "Helm" })
        .applyOutputStyle("concise")
        .build();

      expect(prompt.content).toBeDefined();
      expect(prompt.templateName).toBe("concise");
    });

    it("sets variables from CLI", () => {
      const prompt = PromptBuilder.create()
        .registerBuiltins({ agentName: "Helm" })
        .setVariables({ project_name: "my-project", language: "typescript" })
        .build();

      // Variables are set but not in the default template
      // so they won't appear in output. This tests the API.
      expect(prompt.content).toBeDefined();
    });

    it("produces valid cache key", () => {
      const prompt = PromptBuilder.create()
        .registerBuiltins({ agentName: "Helm" })
        .build();

      expect(prompt.cacheKey).toMatch(/^[0-9a-f]{8}$/);
    });

    it("cache key is stable across different timestamps for identical static inputs", () => {
      const p1 = PromptBuilder.create({ projectRoot: tempDir, homeDir: tempDir })
        .registerBuiltins({ agentName: "Helm", toolCount: 5 })
        .setVariables({ timestamp: "2026-01-01T00:00:00.000Z" }, VariableSource.CLI_FLAG)
        .build();
      const p2 = PromptBuilder.create({ projectRoot: tempDir, homeDir: tempDir })
        .registerBuiltins({ agentName: "Helm", toolCount: 5 })
        .setVariables({ timestamp: "2026-12-31T23:59:59.999Z" }, VariableSource.CLI_FLAG)
        .build();

      expect(p1.cacheKey).toBe(p2.cacheKey);
      expect(p1.content).not.toBe(p2.content);
    });

    it("layers separate static, dynamic, and append", () => {
      const prompt = PromptBuilder.create()
        .registerBuiltins({
          agentName: "Helm",
          providerName: "deepseek",
          toolCount: 5,
          mcpInstructions: "Use tools carefully",
        })
        .append("Extra instructions")
        .build();

      expect(prompt.layers.static).toBeDefined();
      expect(prompt.layers.append).toBe("Extra instructions");
    });

    it("includes MCP instructions in prompt", () => {
      const prompt = PromptBuilder.create()
        .registerBuiltins({
          agentName: "Helm",
          mcpInstructions: "mcp-server: use tools",
        })
        .build();

      expect(prompt.content).toContain("mcp-server: use tools");
    });

    it("includes provider instructions in prompt", () => {
      const prompt = PromptBuilder.create()
        .registerBuiltins({
          agentName: "Helm",
          providerInstructions: "Be concise",
        })
        .build();

      expect(prompt.content).toContain("Be concise");
    });

    it("null system prompt override produces empty content", () => {
      const prompt = PromptBuilder.create()
        .registerBuiltins({ agentName: "Helm" })
        .setSystemPromptOverride(null)
        .build();

      expect(prompt.content).toBe("");
      expect(prompt.templateName).toBe("override");
    });

    it("appends multiple strings correctly, stripping empty entries and deduplicating in order", () => {
      const prompt = PromptBuilder.create({ projectRoot: tempDir, homeDir: tempDir })
        .registerBuiltins({ agentName: "Helm" })
        .append("First append")
        .append("   \n\t  ")
        .append("Second append")
        .append("First append")
        .build();

      expect(prompt.layers.append).toBe("First append\n\nSecond append");
    });

    it("strips excessive blank lines left by omitted conditional sections", () => {
      const prompt = PromptBuilder.create({ projectRoot: tempDir, homeDir: tempDir })
        .registerBuiltins({ agentName: "Helm", providerName: "openai", toolCount: 2 })
        .append("Final rule")
        .build();

      expect(prompt.content).not.toMatch(/\n{3,}/);
      expect(prompt.content).toMatch(/Available tools: 2\n\nFinal rule$/);
    });

    it("orders dynamic layer deterministically and matches template falsy semantics", () => {
      const b1 = PromptBuilder.create({ projectRoot: tempDir, homeDir: tempDir })
        .setVariables({
          mcp_instructions: "MCP rule",
          provider_instructions: "Provider rule",
          timestamp: "2026-05-01T00:00:00Z",
        })
        .build();

      const b2 = PromptBuilder.create({ projectRoot: tempDir, homeDir: tempDir })
        .setVariables({
          timestamp: "2026-05-01T00:00:00Z",
          provider_instructions: "Provider rule",
          mcp_instructions: "MCP rule",
        })
        .build();

      expect(b1.layers.dynamic).toBe(
        "timestamp: 2026-05-01T00:00:00Z\nprovider_instructions: Provider rule\nmcp_instructions: MCP rule",
      );
      expect(b2.layers.dynamic).toBe(b1.layers.dynamic);

      // "false" dynamic variable is omitted consistently across full content, static, and dynamic layers
      const falsyDynamic = PromptBuilder.create({ projectRoot: tempDir, homeDir: tempDir })
        .registerBuiltins({
          agentName: "Helm",
          mcpInstructions: "false",
        })
        .build();
      expect(falsyDynamic.content).not.toContain("<mcp_instructions>");
      expect(falsyDynamic.layers.static).not.toContain("{{mcp_instructions}}");
      expect(falsyDynamic.layers.dynamic).not.toContain("mcp_instructions");
    });

    it("prevents second-pass template injection across variables, instructions, and append", () => {
      const prompt = PromptBuilder.create({ projectRoot: tempDir, homeDir: tempDir })
        .registerBuiltins({
          agentName: "Helm",
          providerName: "openai",
          mcpInstructions: "Do not expand {{agent_name}} or {{#if provider_name}}INJECTED{{/if}}",
        })
        .append("Append literal {{agent_name}}")
        .build();

      expect(prompt.content).toContain("Do not expand {{agent_name}} or {{#if provider_name}}INJECTED{{/if}}");
      expect(prompt.content).toContain("Append literal {{agent_name}}");
    });

    it("supports repeated build() calls without mutating state and clone() for isolated variants", () => {
      const base = PromptBuilder.create({ projectRoot: tempDir, homeDir: tempDir })
        .registerBuiltins({ agentName: "Helm", providerName: "openai", toolCount: 3 })
        .append("Base rule");

      const first = base.build();
      first.layers.append = "tampered";
      const second = base.build();

      expect(second.layers.append).toBe("Base rule");
      expect(second.content).toBe(first.content);
      expect(second.cacheKey).toBe(first.cacheKey);

      const derived = base.clone().setVariables({ agent_name: "ForkAgent" }).append("Derived rule");
      const baseAfter = base.build();
      const derivedPrompt = derived.build();

      expect(baseAfter.content).toContain("Helm");
      expect(baseAfter.content).not.toContain("ForkAgent");
      expect(baseAfter.layers.append).toBe("Base rule");
      expect(derivedPrompt.content).toContain("ForkAgent");
      expect(derivedPrompt.layers.append).toBe("Base rule\n\nDerived rule");
    });

    it("resets stale provider templates on switch and preserves explicit templates", () => {
      const promptsDir = join(tempDir, ".helm", "prompts");
      mkdirSync(promptsDir, { recursive: true });
      writeFileSync(join(promptsDir, "deepseek.tpl"), "DeepSeek custom {{agent_name}}");
      const explicitFile = join(tempDir, "custom.tpl");
      writeFileSync(explicitFile, "Explicit file {{agent_name}}");

      const builder = PromptBuilder.create({
        projectRoot: tempDir,
        homeDir: join(tempDir, "empty-home"),
      }).registerBuiltins({ agentName: "Helm" });

      // Load deepseek.tpl
      const ds = builder.withProvider("deepseek").build();
      expect(ds.content).toBe("DeepSeek custom Helm");
      expect(ds.templateName).toBe("deepseek");

      // Switch to openai (no openai.tpl or default.tpl) -> must reset to built-in default
      const oa = builder.withProvider("openai").build();
      expect(oa.templateName).toBe("default");
      expect(oa.content).not.toContain("DeepSeek custom");
      expect(oa.content).toContain("Helm");

      // Explicit useTemplate("concise") must work even when deepseek.tpl exists
      const concise = PromptBuilder.create({
        projectRoot: tempDir,
        homeDir: join(tempDir, "empty-home"),
      })
        .withProvider("deepseek")
        .useTemplate("concise")
        .registerBuiltins({ agentName: "Helm", providerName: "deepseek" })
        .build();
      expect(concise.templateName).toBe("concise");
      expect(concise.content).toContain("concise coding assistant");

      // withProvider() called after useTemplateFile() must not clobber explicit file
      const explicit = PromptBuilder.create({
        projectRoot: tempDir,
        homeDir: join(tempDir, "empty-home"),
      })
        .useTemplateFile(explicitFile)
        .withProvider("deepseek")
        .registerBuiltins({ agentName: "Helm" })
        .build();
      expect(explicit.content).toBe("Explicit file Helm");
      expect(explicit.templateName).toBe(explicitFile);
    });

    it("clears stale builtin dynamic instructions on subsequent registerBuiltins calls without clobbering CLI overrides", () => {
      const builder = PromptBuilder.create({ projectRoot: tempDir, homeDir: tempDir })
        .registerBuiltins({ agentName: "Helm", mcpInstructions: "Turn 1 MCP" });

      expect(builder.build().content).toContain("Turn 1 MCP");

      builder.registerBuiltins({ agentName: "Helm" });
      expect(builder.build().content).not.toContain("Turn 1 MCP");

      // Higher-priority CLI override survives re-registering builtins without mcpInstructions
      builder.setVariables({ mcp_instructions: "CLI MCP" }, VariableSource.CLI_FLAG);
      builder.registerBuiltins({ agentName: "Helm" });
      expect(builder.build().content).toContain("CLI MCP");
    });

    it("handles output style with keep-coding-instructions: false and resets on built-in concise fallback", () => {
      const stylesDir = join(tempDir, ".helm", "output-styles");
      mkdirSync(stylesDir, { recursive: true });
      writeFileSync(
        join(stylesDir, "minimal.md"),
        "---\nname: Minimal\nkeep-coding-instructions: false\n---\nMinimal style only.",
      );

      const builder = PromptBuilder.create({
        projectRoot: tempDir,
        homeDir: join(tempDir, "empty-home"),
      })
        .registerBuiltins({ agentName: "Helm" })
        .applyOutputStyle("minimal")
        .append("Extra rule");

      const minimal = builder.build();
      expect(minimal.content).toBe("Minimal style only.\n\nExtra rule");
      expect(minimal.layers.static).toBe("");

      // Switching to built-in concise fallback resets outputStyleKeepCoding so CONCISE_TEMPLATE renders
      const concise = builder.applyOutputStyle("concise").build();
      expect(concise.templateName).toBe("concise");
      expect(concise.content).toContain("Helm");
      expect(concise.content).toContain("Extra rule");
      expect(concise.content).not.toContain("Minimal style only.");
    });
  });

  describe("default prompt guidance", () => {
    it("provides concise coding-agent tool guidance in default and concise templates", () => {
      for (const tpl of [DEFAULT_TEMPLATE, CONCISE_TEMPLATE]) {
        expect(tpl.toLowerCase()).toContain("read");
        expect(tpl.toLowerCase()).toContain("minimal");
        expect(tpl.toLowerCase()).toMatch(/test|build/);
        expect(tpl.toLowerCase()).toMatch(/git|shell/);
        expect(tpl.toLowerCase()).toMatch(/error|diagnos/);
      }
      // Keep default template concise (no bloat)
      expect(DEFAULT_TEMPLATE.length).toBeLessThan(1500);
      expect(CONCISE_TEMPLATE.length).toBeLessThan(600);
    });
  });

  describe("buildDefaultPrompt", () => {
    it("builds with minimal options", () => {
      const prompt = buildDefaultPrompt();
      expect(prompt.content).toContain("Helm");
      expect(prompt.templateName).toBe("default");
    });

    it("builds with all options", () => {
      const prompt = buildDefaultPrompt({
        agentName: "TestAgent",
        providerName: "openai",
        modelName: "gpt-4",
        toolCount: 10,
        appendPrompt: "Be helpful",
        loaderOptions: { projectRoot: tempDir, homeDir: tempDir },
      });

      expect(prompt.content).toContain("TestAgent");
      expect(prompt.content).toContain("openai");
      expect(prompt.content).toContain("Be helpful");
    });

    it("respects system prompt override", () => {
      const prompt = buildDefaultPrompt({
        systemPromptOverride: "Override!",
      });

      expect(prompt.content).toBe("Override!");
    });
  });
});
