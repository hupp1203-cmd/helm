import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginLoader, StaticConfigSource } from "./loader.js";

const FIXTURES = resolve(import.meta.dirname, "../fixtures");

/** Create a unique temp directory for a single test. */
function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), "helm-plugin-test-"));
}

/** Recursively remove a directory (best-effort). */
function cleanup(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

describe("PluginLoader", () => {
  it("loads a valid plugin from directory", async () => {
    const loader = new PluginLoader({ pluginDirs: [FIXTURES], skipDefaultDirs: true });
    const results = await loader.loadAll();
    const testResult = results.find((r) => r.pluginName === "test-plugin");
    expect(testResult).toBeDefined();
    expect(testResult!.status).toBe("loaded");
    expect(loader.getLoadedPlugins().some((p) => p.name === "test-plugin")).toBe(true);
  });

  it("registers tools from loaded plugin", async () => {
    const loader = new PluginLoader({ pluginDirs: [FIXTURES], skipDefaultDirs: true });
    await loader.loadAll();
    const tools = loader.getTools();
    const echoTool = tools.find((t) => t.name === "test-plugin__echo");
    expect(echoTool).toBeDefined();
    expect(echoTool!.description).toBe("Echoes input back");
  });

  it("executes plugin tool", async () => {
    const loader = new PluginLoader({ pluginDirs: [FIXTURES], skipDefaultDirs: true });
    await loader.loadAll();
    const tools = loader.getTools();
    const echoTool = tools.find((t) => t.name === "test-plugin__echo")!;
    const result = await echoTool.execute({ text: "hello" });
    expect(result).toBe("echo: hello");
  });

  it("registers skills from loaded plugin", async () => {
    const loader = new PluginLoader({ pluginDirs: [FIXTURES], skipDefaultDirs: true });
    await loader.loadAll();
    const skills = loader.getSkills();
    const greetSkill = skills.find((s) => s.name === "greet");
    expect(greetSkill).toBeDefined();
    expect(greetSkill!.pluginName).toBe("test-plugin");
  });

  it("registers prompts from loaded plugin", async () => {
    const loader = new PluginLoader({ pluginDirs: [FIXTURES], skipDefaultDirs: true });
    await loader.loadAll();
    const prompts = loader.getPrompts();
    const helloPrompt = prompts.find((p) => p.name === "hello");
    expect(helloPrompt).toBeDefined();
    expect(helloPrompt!.template).toBe("Hello, {{name}}!");
  });

  it("skips plugin with invalid manifest (graceful skip)", async () => {
    const loader = new PluginLoader({ pluginDirs: [FIXTURES], skipDefaultDirs: true });
    const results = await loader.loadAll();
    const invalidResult = results.find((r) => r.pluginName === "invalid-manifest-plugin");
    expect(invalidResult).toBeDefined();
    expect(invalidResult!.status).toBe("failed");
    expect(invalidResult!.error).toContain("invalid plugin name");
    expect(loader.count).toBeGreaterThan(0);
  });

  it("fails plugin when explicit manifest.main entry file is missing", async () => {
    const loader = new PluginLoader({ pluginDirs: [FIXTURES], skipDefaultDirs: true });
    const results = await loader.loadAll();
    const brokenResult = results.find((r) => r.pluginName === "broken-plugin");
    expect(brokenResult).toBeDefined();
    expect(brokenResult!.status).toBe("failed");
    expect(brokenResult!.error).toContain("entry file not found");
    const brokenTools = loader.getTools().filter((t) => t.name.startsWith("broken-plugin__"));
    expect(brokenTools).toHaveLength(0);
  });

  it("loads manifest-only plugin with stub tool", async () => {
    const loader = new PluginLoader({ pluginDirs: [FIXTURES], skipDefaultDirs: true });
    await loader.loadAll();
    const tools = loader.getTools();
    const stubTool = tools.find((t) => t.name === "manifest-only__stub-tool");
    expect(stubTool).toBeDefined();
    const result = await stubTool!.execute({});
    expect(result).toContain("no implementation");
  });

  it("skips non-existent plugin directories", async () => {
    const loader = new PluginLoader({ pluginDirs: ["/nonexistent/path"], skipDefaultDirs: true });
    const results = await loader.loadAll();
    expect(results).toHaveLength(0);
    expect(loader.count).toBe(0);
  });

  it("loads plugin with entry file from temp directory", async () => {
    const tmpDir = makeTmpDir();
    try {
      const pluginDir = resolve(tmpDir, "my-plugin");
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(resolve(pluginDir, "plugin.json"), JSON.stringify({
        name: "my-plugin",
        version: "0.1.0",
        tools: [{ name: "test-tool" }],
      }));
      writeFileSync(resolve(pluginDir, "index.js"), `
        export default {
          tools: [{
            name: "test-tool",
            async execute() { return "works"; },
          }],
        };
      `);

      const loader = new PluginLoader({ pluginDirs: [tmpDir], skipDefaultDirs: true });
      const results = await loader.loadAll();
      expect(results).toHaveLength(1);
      expect(results[0]!.status).toBe("loaded");
      expect(loader.getTools()).toHaveLength(1);
    } finally {
      cleanup(tmpDir);
    }
  });

  it("resolves config from StaticConfigSource", async () => {
    const configSource = new StaticConfigSource({ apiKey: "secret-123" });
    const loader = new PluginLoader({
      pluginDirs: [FIXTURES],
      skipDefaultDirs: true,
      configSource,
    });
    await loader.loadAll();
    const plugin = loader.getLoadedPlugins().find((p) => p.name === "test-plugin");
    expect(plugin).toBeDefined();
  });

  it("first plugin wins when duplicates exist", async () => {
    const tmpDir = makeTmpDir();
    try {
      const dir1 = resolve(tmpDir, "dir1");
      const dir2 = resolve(tmpDir, "dir2");
      mkdirSync(resolve(dir1, "dup-plugin"), { recursive: true });
      mkdirSync(resolve(dir2, "dup-plugin"), { recursive: true });

      const manifest = JSON.stringify({ name: "dup-plugin", version: "1.0.0" });
      writeFileSync(resolve(dir1, "dup-plugin", "plugin.json"), manifest);
      writeFileSync(resolve(dir2, "dup-plugin", "plugin.json"), manifest);

      const loader = new PluginLoader({ pluginDirs: [dir1, dir2], skipDefaultDirs: true });
      await loader.loadAll();
      expect(loader.count).toBe(1);
    } finally {
      cleanup(tmpDir);
    }
  });

  it("calls destroy on all plugins", async () => {
    const tmpDir = makeTmpDir();
    try {
      const pluginDir = resolve(tmpDir, "destroy-test");
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(resolve(pluginDir, "plugin.json"), JSON.stringify({
        name: "destroy-test",
        version: "1.0.0",
      }));
      writeFileSync(resolve(pluginDir, "index.js"), `
        export default {
          async destroy() {},
        };
      `);

      const loader = new PluginLoader({ pluginDirs: [tmpDir], skipDefaultDirs: true });
      await loader.loadAll();
      await loader.destroyAll();
    } finally {
      cleanup(tmpDir);
    }
  });

  it("handles multiple plugin directories", async () => {
    const tmpDir = makeTmpDir();
    try {
      const dir1 = resolve(tmpDir, "dir1");
      const dir2 = resolve(tmpDir, "dir2");
      mkdirSync(resolve(dir1, "plugin-a"), { recursive: true });
      mkdirSync(resolve(dir2, "plugin-b"), { recursive: true });

      writeFileSync(resolve(dir1, "plugin-a", "plugin.json"), JSON.stringify({ name: "plugin-a", version: "1.0.0" }));
      writeFileSync(resolve(dir2, "plugin-b", "plugin.json"), JSON.stringify({ name: "plugin-b", version: "2.0.0" }));

      const loader = new PluginLoader({ pluginDirs: [dir1, dir2], skipDefaultDirs: true });
      await loader.loadAll();
      expect(loader.count).toBe(2);
      const names = loader.getLoadedPlugins().map((p) => p.name).sort();
      expect(names).toEqual(["plugin-a", "plugin-b"]);
    } finally {
      cleanup(tmpDir);
    }
  });

  it("emits journal events on load", async () => {
    const tmpDir = makeTmpDir();
    try {
      const events: Record<string, unknown>[] = [];
      const journal = {
        async append(event: Record<string, unknown>) { events.push(event); },
        open: async () => {},
        close: async () => {},
      };
      const loader = new PluginLoader({
        pluginDirs: [tmpDir],
        skipDefaultDirs: true,
        journal: journal as any,
        runId: "test-run",
      });

      const pluginDir = resolve(tmpDir, "journal-test");
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(resolve(pluginDir, "plugin.json"), JSON.stringify({ name: "journal-test", version: "1.0.0" }));

      await loader.loadAll();
      const loadEvent = events.find((e) => e.type === "plugin:load");
      expect(loadEvent).toBeDefined();
      expect(loadEvent!.pluginName).toBe("journal-test");
      expect(loadEvent!.pluginVersion).toBe("1.0.0");
    } finally {
      cleanup(tmpDir);
    }
  });

  it("emits journal events on error", async () => {
    const events: Record<string, unknown>[] = [];
    const journal = {
      async append(event: Record<string, unknown>) { events.push(event); },
      open: async () => {},
      close: async () => {},
    };
    const loader = new PluginLoader({
      pluginDirs: [FIXTURES],
      skipDefaultDirs: true,
      journal: journal as any,
      runId: "test-run",
    });

    await loader.loadAll();
    const errorEvent = events.find((e) => e.type === "plugin:error" && e.pluginName === "invalid-manifest-plugin");
    expect(errorEvent).toBeDefined();
    expect(errorEvent!.message).toContain("invalid plugin name");
  });

  it("rejects manifest.main path traversal outside plugin directory", async () => {
    const tmpDir = makeTmpDir();
    try {
      const pluginDir = resolve(tmpDir, "escape-plugin");
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(resolve(pluginDir, "plugin.json"), JSON.stringify({
        name: "escape-plugin",
        version: "1.0.0",
        main: "../../outside.js",
      }));
      const loader = new PluginLoader({ pluginDirs: [tmpDir], skipDefaultDirs: true });
      const results = await loader.loadAll();
      expect(results[0]!.status).toBe("failed");
      expect(results[0]!.error).toContain("escapes plugin directory");
    } finally {
      cleanup(tmpDir);
    }
  });

  it("discovers plugins installed under node_modules (regular and scoped)", async () => {
    const tmpDir = makeTmpDir();
    try {
      const regularDir = resolve(tmpDir, "node_modules", "helm-plugin-reg");
      const scopedDir = resolve(tmpDir, "node_modules", "@acme", "helm-plugin-scoped");
      mkdirSync(regularDir, { recursive: true });
      mkdirSync(scopedDir, { recursive: true });
      writeFileSync(resolve(regularDir, "plugin.json"), JSON.stringify({ name: "reg-plugin", version: "1.0.0" }));
      writeFileSync(resolve(scopedDir, "plugin.json"), JSON.stringify({ name: "scoped-plugin", version: "2.0.0" }));

      const loader = new PluginLoader({ pluginDirs: [tmpDir], skipDefaultDirs: true });
      const results = await loader.loadAll();
      expect(results.filter((r) => r.status === "loaded")).toHaveLength(2);
      const names = loader.getLoadedPlugins().map((p) => p.name).sort();
      expect(names).toEqual(["reg-plugin", "scoped-plugin"]);
    } finally {
      cleanup(tmpDir);
    }
  });

  it("clears internal maps on destroyAll()", async () => {
    const tmpDir = makeTmpDir();
    try {
      const pluginDir = resolve(tmpDir, "clear-test");
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(resolve(pluginDir, "plugin.json"), JSON.stringify({ name: "clear-test", version: "1.0.0" }));
      const loader = new PluginLoader({ pluginDirs: [tmpDir], skipDefaultDirs: true });
      await loader.loadAll();
      expect(loader.count).toBe(1);
      await loader.destroyAll();
      expect(loader.count).toBe(0);
      expect(loader.getLoadedPlugins()).toHaveLength(0);
    } finally {
      cleanup(tmpDir);
    }
  });

  it("supports scoped StaticConfigSource and stores resolved config on LoadedPlugin", async () => {
    const configSource = new StaticConfigSource({
      "test-plugin:apiKey": "scoped-secret",
      apiKey: "fallback-secret",
    });
    const loader = new PluginLoader({
      pluginDirs: [FIXTURES],
      skipDefaultDirs: true,
      configSource,
    });
    await loader.loadAll();
    const plugin = loader.getLoadedPlugins().find((p) => p.name === "test-plugin");
    expect(plugin?.config).toEqual({ apiKey: "scoped-secret" });
  });

  it("validates installer package specs and lists/uninstalls local plugins", async () => {
    const { installPlugin, listInstalledPlugins, uninstallPlugin } = await import("./installer.js");
    const tmpDir = makeTmpDir();
    try {
      await expect(installPlugin("--evil", tmpDir)).rejects.toThrow("invalid package specifier");
      await expect(installPlugin("pkg; rm -rf /", tmpDir)).rejects.toThrow();

      const pDir = resolve(tmpDir, "local-plug");
      mkdirSync(pDir, { recursive: true });
      writeFileSync(resolve(pDir, "plugin.json"), JSON.stringify({ name: "local-plug", version: "1.2.3" }));
      const listed = listInstalledPlugins(tmpDir);
      expect(listed).toEqual([
        expect.objectContaining({ name: "local-plug", version: "1.2.3" }),
      ]);
      expect(await uninstallPlugin("local-plug", tmpDir)).toBe(true);
      expect(listInstalledPlugins(tmpDir)).toEqual([]);
      expect(await uninstallPlugin("local-plug", tmpDir)).toBe(false);
    } finally {
      cleanup(tmpDir);
    }
  });

  it("isolates destroy() errors across plugins on destroyAll() and unload() without leaving stale state", async () => {
    const tmpDir = makeTmpDir();
    try {
      const events: Record<string, unknown>[] = [];
      const journal = {
        async append(event: Record<string, unknown>) { events.push(event); },
        open: async () => {},
        close: async () => {},
      };

      const flagFile = resolve(tmpDir, "b-destroyed.txt");

      const dirA = resolve(tmpDir, "plug-a");
      mkdirSync(dirA, { recursive: true });
      writeFileSync(
        resolve(dirA, "plugin.json"),
        JSON.stringify({
          name: "plug-a",
          version: "1.0.0",
          tools: [{ name: "ping" }],
          skills: [{ name: "shared-skill" }],
          prompts: [{ name: "shared-prompt" }],
        }),
      );
      writeFileSync(
        resolve(dirA, "index.js"),
        `export default {
          tools: [{ name: "ping", async execute() { return "pong-a"; } }],
          async destroy() { throw new Error("destroy exploded"); },
        };`,
      );

      const dirB = resolve(tmpDir, "plug-b");
      mkdirSync(dirB, { recursive: true });
      writeFileSync(
        resolve(dirB, "plugin.json"),
        JSON.stringify({
          name: "plug-b",
          version: "1.0.0",
          tools: [{ name: "run" }],
        }),
      );
      writeFileSync(
        resolve(dirB, "index.js"),
        `import { writeFileSync } from "node:fs";
        export default {
          tools: [{ name: "run", async execute() { return "ran-b"; } }],
          async destroy() { writeFileSync(${JSON.stringify(flagFile)}, "destroyed"); },
        };`,
      );

      const loader = new PluginLoader({
        pluginDirs: [tmpDir],
        skipDefaultDirs: true,
        journal: journal as any,
      });
      await loader.loadAll();
      expect(loader.count).toBe(2);

      const toolA = loader.getTools().find((t) => t.name === "plug-a__ping")!;
      expect(await toolA.execute({})).toBe("pong-a");

      // Unloading failing plug-a does NOT throw, logs error, removes all registries,
      // and guards stale tool handles
      expect(await loader.unload("plug-a")).toBe(true);
      expect(await loader.unload("plug-a")).toBe(false);
      expect(loader.count).toBe(1);
      expect(loader.getSkills()).toEqual([]);
      expect(loader.getPrompts()).toEqual([]);
      expect(await toolA.execute({})).toContain("not loaded");
      expect(events.some((e) => e.type === "plugin:error" && e.pluginName === "plug-a")).toBe(true);

      // Re-load plug-a and verify destroyAll() still destroys plug-b even when plug-a throws
      await loader.loadOne(dirA);
      expect(loader.count).toBe(2);
      await loader.destroyAll();
      expect(loader.count).toBe(0);
      expect(loader.getTools()).toEqual([]);
      const { existsSync } = await import("node:fs");
      expect(existsSync(flagFile)).toBe(true);
    } finally {
      cleanup(tmpDir);
    }
  });

  it("detects cross-plugin skill/prompt collisions, rolls back failed plugin via destroy(), and frees names on unload", async () => {
    const tmpDir = makeTmpDir();
    try {
      const rollbackMarker = resolve(tmpDir, "b-rolled-back.txt");

      const dirA = resolve(tmpDir, "alpha");
      mkdirSync(dirA, { recursive: true });
      writeFileSync(
        resolve(dirA, "plugin.json"),
        JSON.stringify({
          name: "alpha",
          version: "1.0.0",
          tools: [{ name: "work" }],
          skills: [{ name: "deploy" }],
          prompts: [{ name: "review" }],
        }),
      );

      const dirB = resolve(tmpDir, "beta");
      mkdirSync(dirB, { recursive: true });
      writeFileSync(
        resolve(dirB, "plugin.json"),
        JSON.stringify({
          name: "beta",
          version: "1.0.0",
          tools: [{ name: "extra" }],
          skills: [{ name: "deploy" }],
        }),
      );
      writeFileSync(
        resolve(dirB, "index.js"),
        `import { writeFileSync } from "node:fs";
        export default {
          tools: [{ name: "extra", async execute() { return "beta"; } }],
          async init() {},
          async destroy() { writeFileSync(${JSON.stringify(rollbackMarker)}, "rolled-back"); },
        };`,
      );

      const dirC = resolve(tmpDir, "gamma");
      mkdirSync(dirC, { recursive: true });
      writeFileSync(
        resolve(dirC, "plugin.json"),
        JSON.stringify({
          name: "gamma",
          version: "1.0.0",
          prompts: [{ name: "review" }],
        }),
      );

      const loader = new PluginLoader({ pluginDirs: [tmpDir], skipDefaultDirs: true });
      const results = await loader.loadAll();

      expect(results.find((r) => r.pluginName === "alpha")?.status).toBe("loaded");
      const resB = results.find((r) => r.pluginName === "beta");
      expect(resB?.status).toBe("failed");
      expect(resB?.error).toContain('skill "deploy" collides');
      const resC = results.find((r) => r.pluginName === "gamma");
      expect(resC?.status).toBe("failed");
      expect(resC?.error).toContain('prompt "review" collides');

      // Beta was rolled back (destroy() called) and left ZERO tools in loader
      const { existsSync } = await import("node:fs");
      expect(existsSync(rollbackMarker)).toBe(true);
      expect(loader.getTools().map((t) => t.name)).toEqual(["alpha__work"]);
      expect(loader.count).toBe(1);

      // Once alpha is unloaded, beta can cleanly load and claim "deploy"
      expect(await loader.unload("alpha")).toBe(true);
      const retryB = await loader.loadOne(dirB);
      expect(retryB.status).toBe("loaded");
      expect(loader.getSkills()).toEqual([{ pluginName: "beta", name: "deploy" }]);
      expect(loader.getTools().map((t) => t.name)).toEqual(["beta__extra"]);
    } finally {
      cleanup(tmpDir);
    }
  });

  it("rejects duplicate dynamic tools and malformed module exports with atomic rollback", async () => {
    const tmpDir = makeTmpDir();
    try {
      const rollbackMarker = resolve(tmpDir, "dup-rolled-back.txt");
      const dupDir = resolve(tmpDir, "dup-mod-tools");
      mkdirSync(dupDir, { recursive: true });
      writeFileSync(
        resolve(dupDir, "plugin.json"),
        JSON.stringify({ name: "dup-mod-tools", version: "1.0.0" }),
      );
      writeFileSync(
        resolve(dupDir, "index.js"),
        `import { writeFileSync } from "node:fs";
        export default {
          tools: [
            { name: "same", async execute() { return "1"; } },
            { name: "same", async execute() { return "2"; } },
          ],
          async init() {},
          async destroy() { writeFileSync(${JSON.stringify(rollbackMarker)}, "ok"); },
        };`,
      );

      const badExportDir = resolve(tmpDir, "bad-export");
      mkdirSync(badExportDir, { recursive: true });
      writeFileSync(
        resolve(badExportDir, "plugin.json"),
        JSON.stringify({ name: "bad-export", version: "1.0.0" }),
      );
      writeFileSync(resolve(badExportDir, "index.js"), "export default 42;");

      const loader = new PluginLoader({ pluginDirs: [tmpDir], skipDefaultDirs: true });
      const results = await loader.loadAll();

      const dupRes = results.find((r) => r.pluginName === "dup-mod-tools");
      expect(dupRes?.status).toBe("failed");
      expect(dupRes?.error).toContain('duplicate tool name "same"');
      const { existsSync } = await import("node:fs");
      expect(existsSync(rollbackMarker)).toBe(true);

      const badRes = results.find((r) => r.pluginName === "bad-export");
      expect(badRes?.status).toBe("failed");
      expect(badRes?.error).toContain("must export an object");
      expect(loader.count).toBe(0);
    } finally {
      cleanup(tmpDir);
    }
  });

  it("coalesces concurrent loadOne() calls and rolls back if destroyAll() runs during async init()", async () => {
    const tmpDir = makeTmpDir();
    try {
      const countFile = resolve(tmpDir, "init-count.txt");
      const pluginDir = resolve(tmpDir, "slow-init");
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(
        resolve(pluginDir, "plugin.json"),
        JSON.stringify({ name: "slow-init", version: "1.0.0" }),
      );
      writeFileSync(
        resolve(pluginDir, "index.js"),
        `import { appendFileSync } from "node:fs";
        export default {
          async init() {
            appendFileSync(${JSON.stringify(countFile)}, "i");
            await new Promise((r) => setTimeout(r, 40));
          },
          async destroy() {
            appendFileSync(${JSON.stringify(countFile)}, "d");
          },
        };`,
      );

      const loader = new PluginLoader({ pluginDirs: [tmpDir], skipDefaultDirs: true });
      const [r1, r2] = await Promise.all([loader.loadOne(pluginDir), loader.loadOne(pluginDir)]);
      expect(r1.status).toBe("loaded");
      expect(r2.status).toBe("loaded");
      expect(loader.count).toBe(1);

      const { readFileSync } = await import("node:fs");
      // Concurrent loadOne() coalesced — init() ran exactly once
      expect(readFileSync(countFile, "utf-8")).toBe("i");

      await loader.destroyAll();
      expect(readFileSync(countFile, "utf-8")).toBe("id");

      // Race: destroyAll() called while loadOne() is awaiting init()
      const loadP = loader.loadOne(pluginDir);
      await new Promise((r) => setTimeout(r, 10));
      await loader.destroyAll();
      const raceRes = await loadP;
      expect(raceRes.status).toBe("failed");
      expect(raceRes.error).toContain("destroyed during plugin initialization");
      expect(loader.count).toBe(0);
      // Rollback called destroy() on the late-initializing module
      expect(readFileSync(countFile, "utf-8")).toBe("idid");
    } finally {
      cleanup(tmpDir);
    }
  });

  it("StaticConfigSource ignores Object.prototype keys safely", () => {
    const src = new StaticConfigSource({ apiKey: "val" });
    expect(src.get("test", "toString")).toBeUndefined();
    expect(src.get("test", "constructor")).toBeUndefined();
    expect(src.get("constructor", "toString")).toBeUndefined();
    expect(src.get("test", "apiKey")).toBe("val");
  });
});
