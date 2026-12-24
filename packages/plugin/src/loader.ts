// packages/plugin/src/loader.ts
import { readdirSync, existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, join, basename, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type { Tool, RiskLevel } from "@helm/core";
import type { JsonlJournal } from "@helm/core";
import type {
  PluginManifest,
  LoadedPlugin,
  PluginModule,
  PluginToolImpl,
} from "./types.js";
import { PluginError } from "./types.js";
import { readManifest } from "./manifest.js";

/** Default plugin directories. */
const GLOBAL_PLUGIN_DIR = resolve(homedir(), ".helm", "plugins");

function projectPluginDir(): string {
  return resolve(process.cwd(), ".helm", "plugins");
}

function isInsideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Config resolver: merges env vars + config file values. */
export interface PluginConfigSource {
  /** Read a config value by plugin name and key. Returns undefined if not set. */
  get(pluginName: string, key: string): string | undefined;
}

/** Environment-variable based config source. Looks up HELM_PLUGIN_<NAME>_<KEY>. */
export class EnvConfigSource implements PluginConfigSource {
  get(pluginName: string, key: string): string | undefined {
    const envKey = `HELM_PLUGIN_${pluginName.toUpperCase().replace(/-/g, "_")}_${key.toUpperCase().replace(/-/g, "_")}`;
    return process.env[envKey];
  }
}

/**
 * Static config source — supports either flat `{ key: value }` (backward compatible)
 * or scoped `{ "pluginName:key": value }` / nested `{ pluginName: { key: value } }`.
 */
export class StaticConfigSource implements PluginConfigSource {
  constructor(private readonly values: Record<string, string | Record<string, string>>) {}
  get(pluginName: string, key: string): string | undefined {
    const scoped = this.values[`${pluginName}:${key}`];
    if (typeof scoped === "string") return scoped;
    const pluginMap = this.values[pluginName];
    if (pluginMap && typeof pluginMap === "object" && typeof pluginMap[key] === "string") {
      return pluginMap[key];
    }
    const flat = this.values[key];
    return typeof flat === "string" ? flat : undefined;
  }
}

/** Plugin loader options. */
export interface PluginLoaderOptions {
  /** Additional plugin directories to scan (beyond defaults). */
  pluginDirs?: string[];
  /** If true, skip scanning default directories (~/.helm/plugins/, .helm/plugins/). */
  skipDefaultDirs?: boolean;
  /** Config source for plugin config values. Defaults to EnvConfigSource. */
  configSource?: PluginConfigSource;
  /** Journal for emitting plugin events. */
  journal?: JsonlJournal;
  /** Run ID for journal events. */
  runId?: string;
}

/** Plugin load result — one per scanned directory. */
export interface PluginLoadResult {
  pluginName: string;
  status: "loaded" | "failed";
  error?: string;
}

/**
 * Scans plugin directories, reads manifests, loads plugin modules,
 * and returns tools ready for ToolRuntime registration.
 */
export class PluginLoader {
  private plugins: Map<string, LoadedPlugin> = new Map();
  private modules: Map<string, PluginModule> = new Map();
  private configSource: PluginConfigSource;
  private journal?: JsonlJournal;
  private runId: string;
  private pluginDirs: string[];

  constructor(options: PluginLoaderOptions = {}) {
    this.configSource = options.configSource ?? new EnvConfigSource();
    this.journal = options.journal;
    this.runId = options.runId ?? "plugin";

    // Build directory list: project-level first (higher priority), then global
    this.pluginDirs = [];
    const addDir = (d: string) => {
      const normalized = resolve(d);
      if (existsSync(normalized) && !this.pluginDirs.includes(normalized)) {
        this.pluginDirs.push(normalized);
      }
    };
    if (!options.skipDefaultDirs) {
      addDir(projectPluginDir());
      addDir(GLOBAL_PLUGIN_DIR);
    }
    if (options.pluginDirs) {
      for (const d of options.pluginDirs) {
        addDir(d);
      }
    }
  }

  /**
   * Scan all plugin directories, load each valid plugin.
   * Returns results per plugin so callers can report failures.
   */
  async loadAll(): Promise<PluginLoadResult[]> {
    const results: PluginLoadResult[] = [];

    for (const dir of this.pluginDirs) {
      const entries = this.scanDirectory(dir);
      for (const entry of entries) {
        const result = await this.loadOne(entry);
        results.push(result);
      }
    }

    return results;
  }

  /**
   * Load a single plugin from a directory path.
   * Gracefully skips on failure (returns error instead of throwing).
   */
  async loadOne(pluginDir: string): Promise<PluginLoadResult> {
    const resolvedDir = resolve(pluginDir);
    let manifest: PluginManifest;
    try {
      manifest = readManifest(resolvedDir);
    } catch (err) {
      const name = basename(resolvedDir) || resolvedDir;
      const errorMsg = err instanceof Error ? err.message : String(err);
      await this.emitError(name, errorMsg);
      return { pluginName: name, status: "failed", error: errorMsg };
    }

    // Skip if already loaded (first wins — project-level overrides global)
    if (this.plugins.has(manifest.name)) {
      return { pluginName: manifest.name, status: "loaded" };
    }

    try {
      const loaded = await this.initializePlugin(manifest, resolvedDir);
      this.plugins.set(manifest.name, loaded);

      await this.emitLoad(manifest.name, manifest.version, loaded.tools.length);

      return { pluginName: manifest.name, status: "loaded" };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      await this.emitError(manifest.name, errorMsg);
      return { pluginName: manifest.name, status: "failed", error: errorMsg };
    }
  }

  /** Get all loaded plugins. */
  getLoadedPlugins(): LoadedPlugin[] {
    return Array.from(this.plugins.values());
  }

  /** Get all tools from all loaded plugins (for ToolRuntime registration). */
  getTools(): Tool[] {
    const tools: Tool[] = [];
    for (const plugin of this.plugins.values()) {
      tools.push(...plugin.tools);
    }
    return tools;
  }

  /** Get all skills from all loaded plugins. */
  getSkills(): Array<{ pluginName: string; name: string; description?: string }> {
    const skills: Array<{ pluginName: string; name: string; description?: string }> = [];
    for (const plugin of this.plugins.values()) {
      for (const skill of plugin.skills) {
        skills.push({ pluginName: plugin.name, ...skill });
      }
    }
    return skills;
  }

  /** Get all prompts from all loaded plugins. */
  getPrompts(): Array<{ pluginName: string; name: string; description?: string; template?: string }> {
    const prompts: Array<{ pluginName: string; name: string; description?: string; template?: string }> = [];
    for (const plugin of this.plugins.values()) {
      for (const prompt of plugin.prompts) {
        prompts.push({ pluginName: plugin.name, ...prompt });
      }
    }
    return prompts;
  }

  /** Call destroy() on all loaded plugin modules and clear internal state. */
  async destroyAll(): Promise<void> {
    const entries = Array.from(this.modules.entries());
    this.modules.clear();
    this.plugins.clear();

    await Promise.allSettled(
      entries.map(async ([name, mod]) => {
        try {
          await mod.destroy?.();
        } catch (err) {
          // Best-effort cleanup — log but don't throw
          await this.emitError(name, `destroy failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );
  }

  /** Number of successfully loaded plugins. */
  get count(): number {
    return this.plugins.size;
  }

  // ── Private ───────────────────────────────────────────────────────────

  private isDirectoryLike(fullPath: string, isDir: boolean, isSymlink: boolean): boolean {
    if (isDir) return true;
    if (!isSymlink) return false;
    try {
      return statSync(fullPath).isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Scan a directory for plugin subdirectories (including symlinked dirs
   * and packages installed under node_modules).
   */
  private scanDirectory(dir: string): string[] {
    if (!existsSync(dir)) return [];

    const candidates: string[] = [];
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const fullPath = join(dir, e.name);
        if (e.name === "node_modules") {
          candidates.push(...this.scanNodeModules(fullPath));
          continue;
        }
        if (this.isDirectoryLike(fullPath, e.isDirectory(), e.isSymbolicLink())) {
          candidates.push(fullPath);
        }
      }
    } catch {
      return [];
    }
    return candidates;
  }

  private scanNodeModules(nmDir: string): string[] {
    const candidates: string[] = [];
    try {
      const entries = readdirSync(nmDir, { withFileTypes: true });
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const fullPath = join(nmDir, e.name);
        if (e.name.startsWith("@") && this.isDirectoryLike(fullPath, e.isDirectory(), e.isSymbolicLink())) {
          try {
            const scoped = readdirSync(fullPath, { withFileTypes: true });
            for (const s of scoped) {
              if (s.name.startsWith(".")) continue;
              const scopedPath = join(fullPath, s.name);
              if (
                this.isDirectoryLike(scopedPath, s.isDirectory(), s.isSymbolicLink()) &&
                existsSync(join(scopedPath, "plugin.json"))
              ) {
                candidates.push(scopedPath);
              }
            }
          } catch { /* skip */ }
        } else if (
          this.isDirectoryLike(fullPath, e.isDirectory(), e.isSymbolicLink()) &&
          existsSync(join(fullPath, "plugin.json"))
        ) {
          candidates.push(fullPath);
        }
      }
    } catch {
      return [];
    }
    return candidates;
  }

  /**
   * Initialize a plugin: resolve its entry file, dynamic import, call init.
   */
  private async initializePlugin(
    manifest: PluginManifest,
    pluginDir: string,
  ): Promise<LoadedPlugin> {
    const entryFile = manifest.main ?? "index.js";
    const entryPath = resolve(pluginDir, entryFile);

    // Ensure declared entry file cannot traverse outside pluginDir
    if (!isInsideDir(pluginDir, entryPath)) {
      throw new PluginError(
        `entry file escapes plugin directory: ${entryFile}`,
        manifest.name,
      );
    }

    let module: PluginModule | undefined;

    if (existsSync(entryPath)) {
      let realPluginDir: string;
      let realEntryPath: string;
      try {
        realPluginDir = realpathSync(pluginDir);
        realEntryPath = realpathSync(entryPath);
      } catch (err) {
        throw new PluginError(
          `failed to resolve entry file: ${err instanceof Error ? err.message : String(err)}`,
          manifest.name,
          err,
        );
      }
      if (!isInsideDir(realPluginDir, realEntryPath)) {
        throw new PluginError(
          `entry file escapes plugin directory via symlink: ${entryFile}`,
          manifest.name,
        );
      }

      try {
        const imported = await import(pathToFileURL(realEntryPath).href);
        module = imported.default ?? imported;
      } catch (err) {
        throw new PluginError(
          `failed to import entry file: ${err instanceof Error ? err.message : String(err)}`,
          manifest.name,
          err,
        );
      }
    } else if (manifest.main !== undefined) {
      throw new PluginError(
        `entry file not found: ${entryFile}`,
        manifest.name,
      );
    }

    // Resolve config for this plugin
    const config = this.resolveConfig(manifest);

    // Call init hook if present
    if (module?.init) {
      try {
        await module.init(config);
      } catch (err) {
        throw new PluginError(
          `init() failed: ${err instanceof Error ? err.message : String(err)}`,
          manifest.name,
          err,
        );
      }
    }

    // Build tools from manifest declarations + module implementations;
    // destroy module if buildTools throws after init() succeeded.
    let tools: Tool[];
    try {
      tools = this.buildTools(manifest, module);
    } catch (err) {
      try {
        await module?.destroy?.();
      } catch {
        // Best-effort cleanup
      }
      throw err;
    }

    this.modules.set(manifest.name, module ?? {});

    return {
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      path: pluginDir,
      manifest,
      module,
      tools,
      skills: manifest.skills ?? [],
      prompts: manifest.prompts ?? [],
      config,
    };
  }

  /**
   * Build Tool objects from manifest declarations and module implementations.
   * Manifest declares tools; module provides execute functions.
   * If module has no matching execute, falls back to a stub.
   */
  private buildTools(
    manifest: PluginManifest,
    module: PluginModule | undefined,
  ): Tool[] {
    const manifestTools = manifest.tools ?? [];
    const moduleTools = module?.tools ?? [];

    // Index module tools by name for lookup
    const moduleToolMap = new Map<string, PluginToolImpl>();
    for (const mt of moduleTools) {
      if (mt && typeof mt.name === "string" && typeof mt.execute === "function") {
        moduleToolMap.set(mt.name, mt);
      }
    }

    const tools: Tool[] = [];

    for (const def of manifestTools) {
      const namespacedName = `${manifest.name}__${def.name}`;
      const impl = moduleToolMap.get(def.name);

      const execute = impl?.execute ?? (async () => {
        return `Error: plugin tool "${def.name}" has no implementation`;
      });

      tools.push({
        name: namespacedName,
        description: def.description ?? impl?.description ?? `[Plugin:${manifest.name}] ${def.name}`,
        parameters: def.parameters ?? impl?.parameters ?? { type: "object", properties: {} },
        riskLevel: (def.riskLevel ?? impl?.riskLevel) as RiskLevel | undefined,
        execute,
      });
    }

    // Also register module tools not declared in manifest (dynamic tools)
    for (const impl of moduleTools) {
      if (!impl || typeof impl.name !== "string" || !impl.name.trim() || typeof impl.execute !== "function") {
        continue;
      }
      const alreadyRegistered = manifestTools.some((d) => d.name === impl.name);
      if (alreadyRegistered) continue;

      const namespacedName = `${manifest.name}__${impl.name}`;
      tools.push({
        name: namespacedName,
        description: impl.description ?? `[Plugin:${manifest.name}] ${impl.name}`,
        parameters: impl.parameters ?? { type: "object", properties: {} },
        riskLevel: impl.riskLevel as RiskLevel | undefined,
        execute: impl.execute,
      });
    }

    return tools;
  }

  /**
   * Resolve plugin config from manifest declarations.
   * Reads from config source, falls back to defaults.
   */
  private resolveConfig(manifest: PluginManifest): Record<string, unknown> {
    const config: Record<string, unknown> = {};
    for (const def of manifest.config ?? []) {
      const value = this.configSource.get(manifest.name, def.key);
      if (value !== undefined) {
        config[def.key] = value;
      } else if (def.default !== undefined) {
        config[def.key] = def.default;
      } else if (def.required) {
        throw new PluginError(
          `required config "${def.key}" not set`,
          manifest.name,
        );
      }
    }
    return config;
  }

  private async emitLoad(name: string, version: string, toolCount: number): Promise<void> {
    if (!this.journal) return;
    try {
      await this.journal.append({
        type: "plugin:load",
        runId: this.runId,
        pluginName: name,
        pluginVersion: version,
        toolCount,
        timestamp: Date.now(),
      });
    } catch {
      // Best-effort
    }
  }

  private async emitError(name: string, message: string): Promise<void> {
    if (!this.journal) return;
    try {
      await this.journal.append({
        type: "plugin:error",
        runId: this.runId,
        pluginName: name,
        message,
        timestamp: Date.now(),
      });
    } catch {
      // Best-effort
    }
  }
}
