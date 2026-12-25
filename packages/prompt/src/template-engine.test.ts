// packages/prompt/src/template-engine.test.ts

import { describe, it, expect } from "vitest";
import {
  renderTemplate,
  extractVariables,
  hashContent,
  tokenize,
} from "./template-engine.js";

describe("template-engine", () => {
  describe("tokenize", () => {
    it("splits text and template tokens", () => {
      const tokens = tokenize("Hello {{name}}, you are {{role}}.");
      expect(tokens).toEqual(["Hello ", "{{name}}", ", you are ", "{{role}}", "."]);
    });

    it("handles unclosed brace as text", () => {
      const tokens = tokenize("Hello {{name");
      expect(tokens).toEqual(["Hello ", "{{name"]);
    });

    it("handles no templates", () => {
      const tokens = tokenize("Just plain text.");
      expect(tokens).toEqual(["Just plain text."]);
    });
  });

  describe("renderTemplate", () => {
    it("substitutes simple variables", () => {
      const result = renderTemplate("Hello {{name}}!", { name: "World" });
      expect(result).toBe("Hello World!");
    });

    it("substitutes multiple variables", () => {
      const result = renderTemplate("I am {{agent}} on {{platform}}", {
        agent: "Helm",
        platform: "darwin",
      });
      expect(result).toBe("I am Helm on darwin");
    });

    it("omits undefined variables silently", () => {
      const result = renderTemplate("Hello {{name}} {{missing}}!", {});
      // Undefined variables render as empty, but surrounding whitespace remains
      expect(result).toBe("Hello  !");
    });

    it("handles conditional block with truthy variable", () => {
      const result = renderTemplate(
        "{{#if instructions}}\n{{instructions}}\n{{/if}}",
        { instructions: "Do something" },
      );
      expect(result).toContain("Do something");
    });

    it("handles conditional block with empty variable", () => {
      const result = renderTemplate(
        "Before{{#if instructions}}\n{{instructions}}\n{{/if}}After",
        { instructions: "" },
      );
      expect(result).toBe("BeforeAfter");
    });

    it("handles conditional block with missing variable", () => {
      const result = renderTemplate(
        "Before{{#if instructions}}\n{{instructions}}\n{{/if}}After",
        {},
      );
      expect(result).toBe("BeforeAfter");
    });

    it("handles conditional block with false value", () => {
      const result = renderTemplate(
        "{{#if show}}visible{{/if}}",
        { show: "false" },
      );
      expect(result).toBe("");
    });

    it("strips comments", () => {
      const result = renderTemplate("Hello {{! this is a comment }}World", {});
      expect(result).toBe("Hello World");
    });

    it("handles mixed content", () => {
      const template = `You are {{agent_name}}.
{{! Static section }}
Tools: {{tool_count}}
{{#if provider_instructions}}
Provider: {{provider_instructions}}
{{/if}}`;

      const result = renderTemplate(template, {
        agent_name: "Helm",
        tool_count: "5",
        provider_instructions: "Be concise",
      });

      expect(result).toContain("You are Helm.");
      expect(result).toContain("Tools: 5");
      expect(result).toContain("Provider: Be concise");
      expect(result).not.toContain("{{!");
    });

    it("handles conditional with no body content", () => {
      const result = renderTemplate("A{{#if x}}{{/if}}B", { x: "yes" });
      expect(result).toBe("AB");
    });
  });

  describe("extractVariables", () => {
    it("extracts simple variables", () => {
      const vars = extractVariables("Hello {{name}}, age {{age}}");
      expect(vars).toContain("name");
      expect(vars).toContain("age");
    });

    it("extracts conditional variable names", () => {
      const vars = extractVariables("{{#if show}}visible{{/if}}");
      expect(vars).toContain("show");
    });

    it("extracts variables from conditional body", () => {
      const vars = extractVariables("{{#if show}}{{content}}{{/if}}");
      expect(vars).toContain("show");
      expect(vars).toContain("content");
    });

    it("returns unique names", () => {
      const vars = extractVariables("{{name}} and {{name}}");
      expect(vars.filter((v) => v === "name")).toHaveLength(1);
    });
  });

  describe("hashContent", () => {
    it("returns consistent hash for same content", () => {
      const h1 = hashContent("hello world");
      const h2 = hashContent("hello world");
      expect(h1).toBe(h2);
    });

    it("returns different hash for different content", () => {
      const h1 = hashContent("hello");
      const h2 = hashContent("world");
      expect(h1).not.toBe(h2);
    });

    it("returns 8-char hex string", () => {
      const h = hashContent("test");
      expect(h).toMatch(/^[0-9a-f]{8}$/);
    });

    it("computes exact 32-bit FNV-1a hash without float53 overflow", () => {
      expect(hashContent("hello world")).toBe("d58b3fa7");
    });
  });

  describe("hardening", () => {
    it("does not leak Object.prototype properties", () => {
      expect(renderTemplate("{{toString}}{{constructor}}{{__proto__}}{{prototype}}{{hasOwnProperty}}", {})).toBe("");
      expect(renderTemplate("{{#if toString}}bad{{/if}}{{#if constructor}}bad{{/if}}{{#if __proto__}}bad{{/if}}", {})).toBe("");
    });

    it("blocks prototype-pollution keys even when present as own properties", () => {
      const crafted = JSON.parse('{"__proto__":"pwn","constructor":"pwn","prototype":"pwn","safe":"ok"}') as Record<string, string>;
      expect(renderTemplate("{{__proto__}}{{constructor}}{{prototype}}{{safe}}", crafted)).toBe("ok");
      expect(renderTemplate("{{#if __proto__}}bad{{/if}}{{#if constructor}}bad{{/if}}{{#if safe}}good{{/if}}", crafted)).toBe("good");
    });

    it("ignores inherited properties from custom prototypes", () => {
      const proto = { secret: "leaked" };
      const vars = Object.create(proto) as Record<string, string>;
      vars.visible = "ok";
      expect(renderTemplate("{{secret}}|{{visible}}", vars)).toBe("|ok");
    });

    it("prevents second-pass template injection from variable values", () => {
      expect(
        renderTemplate("Msg: {{user_input}}", {
          user_input: "{{secret}} {{#if secret}}LEAKED{{/if}} \\{{escaped}}",
          secret: "TOP_SECRET",
        }),
      ).toBe("Msg: {{secret}} {{#if secret}}LEAKED{{/if}} \\{{escaped}}");
    });

    it("supports escaping braces with backslash in all positions", () => {
      expect(renderTemplate("literal \\{{not_a_var}} and {{x}}", { x: "ok" })).toBe(
        "literal {{not_a_var}} and ok",
      );
      // Standalone escaped tag must not be re-parsed as a real variable
      expect(renderTemplate("\\{{secret}}", { secret: "LEAKED" })).toBe("{{secret}}");
      // Adjacent real + escaped tags
      expect(renderTemplate("{{a}}\\{{b}}", { a: "1", b: "2" })).toBe("1{{b}}");
      expect(renderTemplate("\\{{a}}{{b}}", { a: "1", b: "2" })).toBe("{{a}}2");
      // Multiple escaped tags spanning the entire string
      expect(renderTemplate("\\{{a}} text \\{{b}}", { a: "1", b: "2" })).toBe("{{a}} text {{b}}");
      // Escaped conditional directives
      expect(renderTemplate("\\{{#if x}}literal\\{{/if}}", { x: "1" })).toBe("{{#if x}}literal{{/if}}");
      // Even backslashes emit literal backslashes and expand the tag
      expect(renderTemplate("\\\\{{x}}", { x: "ok" })).toBe("\\ok");
      // Odd backslashes emit literal backslashes and escape the tag
      expect(renderTemplate("\\\\\\{{x}}", { x: "ok" })).toBe("\\{{x}}");
      // Unrelated backslashes remain untouched
      expect(renderTemplate("C:\\Users\\{{name}}", { name: "alice" })).toBe("C:\\Users{{name}}");
      expect(renderTemplate("C:\\Users\\\\{{name}}", { name: "alice" })).toBe("C:\\Users\\alice");
      expect(renderTemplate("path\\to\\file", {})).toBe("path\\to\\file");
    });

    it("does not extract escaped variables, empty tags, or malformed directives", () => {
      expect(extractVariables("\\{{escaped}} {{real}} {{}} {{#if}}")).toEqual(["real"]);
    });

    it("renders unclosed brace without eating trailing text or subsequent valid tags", () => {
      expect(renderTemplate("Hello {{name world", { name: "Helm" })).toBe("Hello {{name world");
      expect(renderTemplate("Use {{ syntax: {{name}}", { name: "Helm" })).toBe("Use {{ syntax: Helm");
      expect(renderTemplate("{{{name}}}", { name: "Helm" })).toBe("{Helm}");
      expect(renderTemplate("empty {{}} and {{   }}", { "": "bad" })).toBe("empty {{}} and {{   }}");
    });

    it("supports tab/newline in #if directive", () => {
      expect(renderTemplate("{{#if\tshow}}yes{{/if}}", { show: "1" })).toBe("yes");
      expect(renderTemplate("{{#if\nshow}}yes{{/if}}", { show: "1" })).toBe("yes");
    });

    it("handles nested and sibling conditionals", () => {
      const tpl = "{{#if a}}A[{{#if b}}B{{/if}}]{{/if}}|{{#if c}}C{{/if}}";
      expect(renderTemplate(tpl, { a: "1", b: "1", c: "1" })).toBe("A[B]|C");
      expect(renderTemplate(tpl, { a: "1", b: "", c: "1" })).toBe("A[]|C");
      expect(renderTemplate(tpl, { a: "", b: "1", c: "1" })).toBe("|C");
      expect(renderTemplate(tpl, { a: "false", b: "1", c: "" })).toBe("|");
    });

    it("treats unclosed #if as literal text without swallowing valid inner blocks", () => {
      expect(renderTemplate("{{#if outer}}keep {{#if inner}}yes{{/if}}", { inner: "1" })).toBe(
        "{{#if outer}}keep yes",
      );
      expect(renderTemplate("{{#if}}plain{{/if}}", {})).toBe("{{#if}}plain");
    });

    it("bounds deeply nested conditionals without stack overflow", () => {
      const depth = 60;
      const tpl = "{{#if a}}".repeat(depth) + "ok" + "{{/if}}".repeat(depth);
      const rendered = renderTemplate(tpl, { a: "1" });
      expect(rendered).toContain("ok");
      expect(renderTemplate(tpl, { a: "" })).toBe("");
    });

    it("handles falsy values vs missing/null/undefined in non-strict and strict modes", () => {
      // Substitution preserves 0, false, and ""
      expect(
        renderTemplate("{{n}}|{{b}}|{{e}}|{{u}}|{{nil}}", {
          n: 0,
          b: false,
          e: "",
          u: undefined,
          nil: null,
        }),
      ).toBe("0|false|||");

      // Conditionals treat undefined, null, "", false, "false", and numeric 0 as falsy; string "0" as truthy
      expect(renderTemplate("{{#if v}}yes{{/if}}", { v: undefined })).toBe("");
      expect(renderTemplate("{{#if v}}yes{{/if}}", { v: null })).toBe("");
      expect(renderTemplate("{{#if v}}yes{{/if}}", { v: "" })).toBe("");
      expect(renderTemplate("{{#if v}}yes{{/if}}", { v: false })).toBe("");
      expect(renderTemplate("{{#if v}}yes{{/if}}", { v: "false" })).toBe("");
      expect(renderTemplate("{{#if v}}yes{{/if}}", { v: 0 })).toBe("");
      expect(renderTemplate("{{#if v}}yes{{/if}}", { v: "0" })).toBe("yes");

      // Strict mode allows 0, false, and ""
      expect(
        renderTemplate("{{n}}|{{b}}|{{e}}", { n: 0, b: false, e: "" }, { strict: true }),
      ).toBe("0|false|");

      // Strict mode throws on missing, undefined, or null
      expect(() => renderTemplate("{{missing}}", {}, { strict: true })).toThrow(
        "Missing template variable: missing",
      );
      expect(() => renderTemplate("{{x}}", { x: undefined }, { strict: true })).toThrow(
        "Missing template variable: x",
      );
      expect(() => renderTemplate("{{x}}", { x: null }, { strict: true })).toThrow(
        "Missing template variable: x",
      );

      // Strict mode allows optional conditional blocks when condition is absent/falsy
      expect(renderTemplate("{{#if opt}}{{opt}}{{/if}}", {}, { strict: true })).toBe("");
      // Strict mode still throws if a truthy branch references a missing variable
      expect(() =>
        renderTemplate("{{#if ok}}{{missing}}{{/if}}", { ok: "1" }, { strict: true }),
      ).toThrow("Missing template variable: missing");
    });
  });
});
