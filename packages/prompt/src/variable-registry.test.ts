// packages/prompt/src/variable-registry.test.ts

import { describe, it, expect } from "vitest";
import {
  VariableRegistry,
  registerBuiltinVariables,
  parseCliVariable,
  loadVariablesFromFile,
} from "./variable-registry.js";
import { VariableSource } from "./types.js";

describe("variable-registry", () => {
  describe("VariableRegistry", () => {
    it("sets and gets a variable", () => {
      const reg = new VariableRegistry();
      reg.set("name", "Helm", VariableSource.BUILTIN);
      expect(reg.get("name")).toBe("Helm");
    });

    it("returns undefined for missing variable", () => {
      const reg = new VariableRegistry();
      expect(reg.get("missing")).toBeUndefined();
    });

    it("reports has() correctly", () => {
      const reg = new VariableRegistry();
      expect(reg.has("name")).toBe(false);
      reg.set("name", "Helm", VariableSource.BUILTIN);
      expect(reg.has("name")).toBe(true);
    });

    it("higher priority overrides lower", () => {
      const reg = new VariableRegistry();
      reg.set("name", "Default", VariableSource.BUILTIN);
      reg.set("name", "Override", VariableSource.CLI_FLAG);
      expect(reg.get("name")).toBe("Override");
    });

    it("same priority overrides (last wins)", () => {
      const reg = new VariableRegistry();
      reg.set("name", "First", VariableSource.BUILTIN);
      reg.set("name", "Second", VariableSource.BUILTIN);
      expect(reg.get("name")).toBe("Second");
    });

    it("lower priority does NOT override higher", () => {
      const reg = new VariableRegistry();
      reg.set("name", "CLI", VariableSource.CLI_FLAG);
      reg.set("name", "Builtin", VariableSource.BUILTIN);
      expect(reg.get("name")).toBe("CLI");
    });

    it("toRecord returns a null-prototype record with all variables", () => {
      const reg = new VariableRegistry();
      reg.set("a", "1", VariableSource.BUILTIN);
      reg.set("b", "2", VariableSource.CLI_FLAG);
      const record = reg.toRecord();
      expect(Object.getPrototypeOf(record)).toBeNull();
      expect(record).toEqual({ a: "1", b: "2" });
    });

    it("ignores empty and prototype-pollution keys safely", () => {
      const reg = new VariableRegistry();
      reg.set("", "empty", VariableSource.CLI_FLAG);
      reg.set("__proto__", "evil", VariableSource.CLI_FLAG);
      reg.set("constructor", "evil", VariableSource.CLI_FLAG);
      reg.set("prototype", "evil", VariableSource.CLI_FLAG);
      reg.set("toString", "safe-string", VariableSource.CLI_FLAG);

      expect(reg.has("")).toBe(false);
      expect(reg.has("__proto__")).toBe(false);
      expect(reg.has("constructor")).toBe(false);
      expect(reg.has("prototype")).toBe(false);
      expect(reg.get("toString")).toBe("safe-string");
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.prototype.toString).toBeTypeOf("function");
    });

    it("deletes variables and allows re-registration at lower priority", () => {
      const reg = new VariableRegistry();
      reg.set("k", "cli", VariableSource.CLI_FLAG);
      expect(reg.delete("k")).toBe(true);
      expect(reg.delete("k")).toBe(false);
      expect(reg.has("k")).toBe(false);

      reg.set("k", "builtin", VariableSource.BUILTIN);
      expect(reg.get("k")).toBe("builtin");
      expect(reg.getSource("k")).toBe(VariableSource.BUILTIN);
    });

    it("clone produces an independent copy", () => {
      const orig = new VariableRegistry();
      orig.set("a", "1", VariableSource.GLOBAL_FILE);
      const copy = orig.clone();
      copy.set("a", "2", VariableSource.CLI_FLAG);
      copy.set("b", "3", VariableSource.BUILTIN);

      expect(orig.get("a")).toBe("1");
      expect(orig.has("b")).toBe(false);
      expect(copy.get("a")).toBe("2");
      expect(copy.get("b")).toBe("3");
    });

    it("getSource returns correct source", () => {
      const reg = new VariableRegistry();
      reg.set("key", "val", VariableSource.PROJECT_FILE);
      expect(reg.getSource("key")).toBe(VariableSource.PROJECT_FILE);
    });

    it("merge combines registries respecting priority", () => {
      const reg1 = new VariableRegistry();
      reg1.set("a", "high", VariableSource.CLI_FLAG);

      const reg2 = new VariableRegistry();
      reg2.set("a", "low", VariableSource.BUILTIN);
      reg2.set("b", "new", VariableSource.GLOBAL_FILE);

      reg1.merge(reg2);
      expect(reg1.get("a")).toBe("high"); // CLI_FLAG > BUILTIN
      expect(reg1.get("b")).toBe("new");
    });

    it("names returns all keys", () => {
      const reg = new VariableRegistry();
      reg.set("x", "1", VariableSource.BUILTIN);
      reg.set("y", "2", VariableSource.BUILTIN);
      expect(reg.names()).toEqual(expect.arrayContaining(["x", "y"]));
    });

    it("clear removes all variables", () => {
      const reg = new VariableRegistry();
      reg.set("a", "1", VariableSource.BUILTIN);
      reg.clear();
      expect(reg.get("a")).toBeUndefined();
    });
  });

  describe("registerBuiltinVariables", () => {
    it("registers default variables", () => {
      const reg = new VariableRegistry();
      registerBuiltinVariables(reg, {
        agentName: "Helm",
        providerName: "deepseek",
        modelName: "deepseek-chat",
        toolCount: 5,
      });

      expect(reg.get("agent_name")).toBe("Helm");
      expect(reg.get("provider_name")).toBe("deepseek");
      expect(reg.get("model_name")).toBe("deepseek-chat");
      expect(reg.get("tool_count")).toBe("5");
      expect(reg.get("platform")).toBe(process.platform);
      expect(reg.get("shell")).toBeDefined();
      expect(reg.get("timestamp")).toBeDefined();
    });

    it("uses defaults when options are missing or non-finite", () => {
      const reg = new VariableRegistry();
      const prevShell = process.env.SHELL;
      process.env.SHELL = "";
      try {
        registerBuiltinVariables(reg, { toolCount: Number.NaN });
        expect(reg.get("agent_name")).toBe("Helm");
        expect(reg.get("provider_name")).toBe("unknown");
        expect(reg.get("tool_count")).toBe("0");
        expect(reg.get("shell")).toBe("/bin/sh");
      } finally {
        if (prevShell === undefined) {
          delete process.env.SHELL;
        } else {
          process.env.SHELL = prevShell;
        }
      }
    });
  });

  describe("parseCliVariable", () => {
    it("parses key=value", () => {
      expect(parseCliVariable("project=helm")).toEqual(["project", "helm"]);
    });

    it("handles value with equals sign and empty value", () => {
      expect(parseCliVariable("url=http://x.com?a=1")).toEqual(["url", "http://x.com?a=1"]);
      expect(parseCliVariable("empty=")).toEqual(["empty", ""]);
    });

    it("trims key whitespace and rejects invalid or dangerous keys", () => {
      expect(parseCliVariable(" key =val")).toEqual(["key", "val"]);
      expect(parseCliVariable("   =val")).toBeNull();
      expect(parseCliVariable("__proto__=evil")).toBeNull();
      expect(parseCliVariable("constructor=evil")).toBeNull();
      expect(parseCliVariable("prototype=evil")).toBeNull();
    });

    it("returns null for missing equals", () => {
      expect(parseCliVariable("noequals")).toBeNull();
    });

    it("returns null for empty key", () => {
      expect(parseCliVariable("=value")).toBeNull();
    });
  });

  describe("loadVariablesFromFile", () => {
    it("loads valid string entries, strips BOM, and drops dangerous/non-string entries", () => {
      const reg = new VariableRegistry();
      const json = '\uFEFF{"ok":"yes","num":123,"":"empty","__proto__":"bad","constructor":"bad","prototype":"bad"}';
      loadVariablesFromFile("/fake/vars.json", VariableSource.PROJECT_FILE, reg, () => json);

      expect(reg.get("ok")).toBe("yes");
      expect(reg.getSource("ok")).toBe(VariableSource.PROJECT_FILE);
      expect(reg.has("num")).toBe(false);
      expect(reg.has("")).toBe(false);
      expect(reg.has("__proto__")).toBe(false);
      expect(reg.has("constructor")).toBe(false);
      expect(reg.has("prototype")).toBe(false);
    });

    it("silently skips read errors, invalid JSON, null, and arrays", () => {
      const reg = new VariableRegistry();
      loadVariablesFromFile("/missing.json", VariableSource.GLOBAL_FILE, reg, () => {
        throw new Error("ENOENT");
      });
      loadVariablesFromFile("/bad.json", VariableSource.GLOBAL_FILE, reg, () => "{invalid");
      loadVariablesFromFile("/arr.json", VariableSource.GLOBAL_FILE, reg, () => '["a","b"]');
      loadVariablesFromFile("/null.json", VariableSource.GLOBAL_FILE, reg, () => "null");
      expect(reg.names()).toEqual([]);
    });
  });
});
