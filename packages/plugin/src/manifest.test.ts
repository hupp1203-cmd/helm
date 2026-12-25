import { describe, it, expect } from "vitest";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { readManifest, validateManifest } from "./manifest.js";
import { PluginError } from "./types.js";

const FIXTURES = resolve(import.meta.dirname, "../fixtures");

describe("readManifest", () => {
  it("reads a valid plugin manifest", () => {
    const manifest = readManifest(resolve(FIXTURES, "test-plugin"));
    expect(manifest.name).toBe("test-plugin");
    expect(manifest.version).toBe("1.0.0");
    expect(manifest.description).toBe("A test plugin for unit tests");
    expect(manifest.main).toBe("index.js");
    expect(manifest.tools).toHaveLength(1);
    expect(manifest.tools![0]!.name).toBe("echo");
    expect(manifest.skills).toHaveLength(1);
    expect(manifest.skills![0]!.name).toBe("greet");
    expect(manifest.prompts).toHaveLength(1);
    expect(manifest.prompts![0]!.name).toBe("hello");
    expect(manifest.config).toHaveLength(1);
    expect(manifest.config![0]!.key).toBe("apiKey");
  });

  it("throws PluginError when manifest not found", () => {
    expect(() => readManifest("/nonexistent/path")).toThrow(PluginError);
    expect(() => readManifest("/nonexistent/path")).toThrow("manifest not found");
  });

  it("throws PluginError for invalid JSON", () => {
    const tmpDir = resolve(FIXTURES, ".tmp-invalid-json");
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(resolve(tmpDir, "plugin.json"), "not json {{{");
    try {
      expect(() => readManifest(tmpDir)).toThrow(PluginError);
      expect(() => readManifest(tmpDir)).toThrow("invalid JSON");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("validateManifest", () => {
  it("validates a minimal manifest", () => {
    const result = validateManifest({ name: "my-plugin", version: "1.0.0" }, "/tmp");
    expect(result.name).toBe("my-plugin");
    expect(result.version).toBe("1.0.0");
  });

  it("rejects missing name", () => {
    expect(() => validateManifest({ version: "1.0.0" }, "/tmp")).toThrow('missing required field "name"');
  });

  it("rejects empty name", () => {
    expect(() => validateManifest({ name: "", version: "1.0.0" }, "/tmp")).toThrow('missing required field "name"');
  });

  it("rejects missing version", () => {
    expect(() => validateManifest({ name: "test" }, "/tmp")).toThrow('missing required field "version"');
  });

  it("rejects invalid plugin name format", () => {
    expect(() => validateManifest({ name: "INVALID NAME!", version: "1.0.0" }, "/tmp")).toThrow("invalid plugin name");
  });

  it("accepts valid plugin name with hyphens", () => {
    const result = validateManifest({ name: "my-cool-plugin", version: "1.0.0" }, "/tmp");
    expect(result.name).toBe("my-cool-plugin");
  });

  it("rejects non-object manifest", () => {
    expect(() => validateManifest("string", "/tmp")).toThrow("must be a JSON object");
    expect(() => validateManifest(null, "/tmp")).toThrow("must be a JSON object");
  });

  it("validates tools array", () => {
    const result = validateManifest({
      name: "test",
      version: "1.0.0",
      tools: [{ name: "tool1" }],
    }, "/tmp");
    expect(result.tools).toHaveLength(1);
    expect(result.tools![0]!.name).toBe("tool1");
  });

  it("rejects invalid tools array", () => {
    expect(() => validateManifest({
      name: "test",
      version: "1.0.0",
      tools: "not-array",
    }, "/tmp")).toThrow('"tools" must be an array');
  });

  it("rejects tool without name", () => {
    expect(() => validateManifest({
      name: "test",
      version: "1.0.0",
      tools: [{}],
    }, "/tmp")).toThrow('tools[0] missing required field "name"');
  });

  it("validates skills array", () => {
    const result = validateManifest({
      name: "test",
      version: "1.0.0",
      skills: [{ name: "my-skill", description: "does things" }],
    }, "/tmp");
    expect(result.skills).toHaveLength(1);
    expect(result.skills![0]!.name).toBe("my-skill");
  });

  it("validates prompts array", () => {
    const result = validateManifest({
      name: "test",
      version: "1.0.0",
      prompts: [{ name: "my-prompt", template: "Hello {{name}}" }],
    }, "/tmp");
    expect(result.prompts).toHaveLength(1);
    expect(result.prompts![0]!.template).toBe("Hello {{name}}");
  });

  it("validates config array", () => {
    const result = validateManifest({
      name: "test",
      version: "1.0.0",
      config: [{ key: "apiKey", required: true }],
    }, "/tmp");
    expect(result.config).toHaveLength(1);
    expect(result.config![0]!.key).toBe("apiKey");
    expect(result.config![0]!.required).toBe(true);
  });

  it("rejects arrays where objects are expected", () => {
    expect(() => validateManifest([], "/tmp")).toThrow("must be a JSON object");
    expect(() => validateManifest({
      name: "test",
      version: "1.0.0",
      tools: [[]],
    }, "/tmp")).toThrow("tools[0] must be an object");
    expect(() => validateManifest({
      name: "test",
      version: "1.0.0",
      tools: [{ name: "t", parameters: [] }],
    }, "/tmp")).toThrow("tools[0].parameters must be an object");
  });

  it("rejects invalid riskLevel values", () => {
    expect(() => validateManifest({
      name: "test",
      version: "1.0.0",
      tools: [{ name: "t", riskLevel: "EXTREME" }],
    }, "/tmp")).toThrow("riskLevel must be one of LOW, MEDIUM, HIGH, CRITICAL");
  });

  it("validates semver version strings and rejects malformed versions", () => {
    expect(validateManifest({ name: "p", version: "2.3.4-beta.1+build.9" }, "/tmp").version).toBe(
      "2.3.4-beta.1+build.9",
    );
    for (const badVersion of ["1.0", "v1.0.0", "not-semver", "1.0.0; rm -rf /", "01.0.0"]) {
      expect(() => validateManifest({ name: "p", version: badVersion }, "/tmp")).toThrow(
        "invalid plugin version",
      );
    }
  });

  it("rejects invalid types on optional manifest fields instead of silently ignoring them", () => {
    expect(() => validateManifest({ name: "p", version: "1.0.0", description: 123 }, "/tmp")).toThrow(
      '"description" must be a string',
    );
    expect(() => validateManifest({ name: "p", version: "1.0.0", main: 123 }, "/tmp")).toThrow(
      '"main" must be a non-empty string',
    );
    expect(() => validateManifest({ name: "p", version: "1.0.0", main: "   " }, "/tmp")).toThrow(
      '"main" must be a non-empty string',
    );
    expect(() =>
      validateManifest({ name: "p", version: "1.0.0", tools: [{ name: "t", description: 42 }] }, "/tmp"),
    ).toThrow("tools[0].description must be a string");
    expect(() =>
      validateManifest({ name: "p", version: "1.0.0", skills: [{ name: "s", description: {} }] }, "/tmp"),
    ).toThrow("skills[0].description must be a string");
    expect(() =>
      validateManifest({ name: "p", version: "1.0.0", prompts: [{ name: "pr", template: 99 }] }, "/tmp"),
    ).toThrow("prompts[0].template must be a string");
    expect(() =>
      validateManifest({ name: "p", version: "1.0.0", config: [{ key: "k", required: "true" }] }, "/tmp"),
    ).toThrow("config[0].required must be a boolean");
  });

  it("rejects path traversal, absolute paths, Windows drives, and control chars in manifest.main", () => {
    for (const badMain of [
      "../../outside.js",
      "sub/../../escape.js",
      "/etc/passwd",
      "\\Windows\\evil.js",
      "C:\\Windows\\evil.js",
      ".",
      "./",
    ]) {
      expect(() => validateManifest({ name: "p", version: "1.0.0", main: badMain }, "/tmp")).toThrow(
        "escapes plugin directory",
      );
    }
    expect(() =>
      validateManifest({ name: "p", version: "1.0.0", main: "index.js\0.txt" }, "/tmp"),
    ).toThrow("control characters");
    expect(validateManifest({ name: "p", version: "1.0.0", main: "dist/index.js" }, "/tmp").main).toBe(
      "dist/index.js",
    );
  });

  it("rejects traversal, invalid identifiers, prototype-pollution keys, and duplicates in manifest items", () => {
    for (const badName of ["../escape", "a/b", "/slash", "bad name", "__proto__", "constructor", "prototype"]) {
      expect(() =>
        validateManifest({ name: "p", version: "1.0.0", tools: [{ name: badName }] }, "/tmp"),
      ).toThrow();
      expect(() =>
        validateManifest({ name: "p", version: "1.0.0", skills: [{ name: badName }] }, "/tmp"),
      ).toThrow();
      expect(() =>
        validateManifest({ name: "p", version: "1.0.0", prompts: [{ name: badName }] }, "/tmp"),
      ).toThrow();
      expect(() =>
        validateManifest({ name: "p", version: "1.0.0", config: [{ key: badName }] }, "/tmp"),
      ).toThrow();
    }
    expect(() => validateManifest({ name: "constructor", version: "1.0.0" }, "/tmp")).toThrow(
      "invalid plugin name",
    );

    expect(() =>
      validateManifest({ name: "p", version: "1.0.0", tools: [{ name: "a" }, { name: "a" }] }, "/tmp"),
    ).toThrow('duplicate tool name "a"');
    expect(() =>
      validateManifest({ name: "p", version: "1.0.0", skills: [{ name: "s" }, { name: "s" }] }, "/tmp"),
    ).toThrow('duplicate skill name "s"');
    expect(() =>
      validateManifest({ name: "p", version: "1.0.0", prompts: [{ name: "pr" }, { name: "pr" }] }, "/tmp"),
    ).toThrow('duplicate prompt name "pr"');
    expect(() =>
      validateManifest({ name: "p", version: "1.0.0", config: [{ key: "k" }, { key: "k" }] }, "/tmp"),
    ).toThrow('duplicate config key "k"');
  });

  it("readManifest rejects symlinked plugin.json escaping plugin directory", async () => {
    const { mkdtempSync, symlinkSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const base = mkdtempSync(resolve(tmpdir(), "helm-manifest-sym-"));
    try {
      const outside = resolve(base, "outside.json");
      const pluginDir = resolve(base, "plug");
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(outside, JSON.stringify({ name: "sym-plug", version: "1.0.0" }));
      symlinkSync(outside, resolve(pluginDir, "plugin.json"));

      expect(() => readManifest(pluginDir)).toThrow("escapes plugin directory via symlink");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
