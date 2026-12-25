// packages/plugin/src/loader.ts
import { readdirSync, existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, join, basename, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type { Tool, RiskLevel } from "@helm/core";
import type { JsonlJournal } from "@helm/core";
import type {
  PluginManifest,
  PluginSkillDef,
  LoadedPlugin,
  PluginModule,
  PluginToolImpl,
} from "./types.js";
import { PluginError } from "./types.js";
import { readManifest, isValidPluginIdentifier } from "./manifest.js";

/** Default plugin directories. */
const GLOBAL_PLUGIN_DIR = resolve(homedir(), ".helm", "plugins");
const VALID_RISK_LEVELS = new Set(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);

function projectPluginDir(): string {
  return resolve(process.cwd(), ".helm", "plugins");
}

function isInsideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
    const scopedKey = `${pluginName}:${key}`;
    if (Object.prototype.hasOwnProperty.call(this.values, scopedKey)) {
      const scoped = this.values[scopedKey];
      if (typeof scoped === "string") return scoped;
    }
    if (Object.prototype.hasOwnProperty.call(this.values, pluginName)) {
      const pluginMap = this.values[pluginName];
      if (
        isPlainObject(pluginMap) &&
        Object.prototype.hasOwnProperty.call(pluginMap, key) &&
        typeof pluginMap[key] === "string"
      ) {
        return pluginMap[key];
      }
    }
    if (Object.prototype.hasOwnProperty.call(this.values, key)) {
      const flat = this.values[key];
      return typeof flat === "string" ? flat : undefined;
    }
    return undefined;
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
 * enforces collision-free registration with atomic rollback on partial failure,
 * and returns tools ready for ToolRuntime registration.
 */
export class PluginLoader {
  private plugins: Map<string, LoadedPlugin> = new Map();
  private modules: Map<string, PluginModule> = new Map();
  private activeTokens: Map<string, symbol> = new Map();
  private toolOwners: Map<string, string> = new Map();
  private skillOwners: Map<string, string> = new Map();
  private promptOwners: Map<string, string> = new Map();
  private loadingPlugins: Map<string, Promise<PluginLoadResult>> = new Map();
  private destroyGeneration = 0;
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

    // Coalesce concurrent loadOne() calls for the same plugin name
    const inFlight = this.loadingPlugins.get(manifest.name);
    if (inFlight) {
      return inFlight;
    }

    const gen = this.destroyGeneration;
    const loadPromise = (async (): Promise<PluginLoadResult> => {
      try {
        const loaded = await this.initializePlugin(manifest, resolvedDir, gen);
        await this.emitLoad(manifest.name, manifest.version, loaded.tools.length);
        return { pluginName: manifest.name, status: "loaded" };
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        await this.emitError(manifest.name, errorMsg);
        return { pluginName: manifest.name, status: "failed", error: errorMsg };
      }
    })();

    this.loadingPlugins.set(manifest.name, loadPromise);
    try {
      return await loadPromise;
    } finally {
      if (this.loadingPlugins.get(manifest.name) === loadPromise) {
        this.loadingPlugins.delete(manifest.name);
      }
    }
  }

  /**
   * Unload a single plugin by name: atomically removes it and its tools/skills/prompts
   * from all registries, then calls destroy() with error isolation.
   * Returns true if the plugin was loaded and removed, false otherwise.
   */
  async unload(pluginName: string): Promise<boolean> {
    const plugin = this.plugins.get(pluginName);
    const mod = this.modules.get(pluginName);
    if (!plugin && !mod) {
      return false;
    }

    // Atomically remove all state & registry entries before invoking destroy()
    // so a failing destroy() can never leave stale entries behind.
    this.plugins.delete(pluginName);
    this.modules.delete(pluginName);
    this.activeTokens.delete(pluginName);
    this.unregisterOwners(pluginName);

    if (mod && typeof mod.destroy === "function") {
      try {
        await mod.destroy();
      } catch (err) {
        await this.emitError(
          pluginName,
          `destroy failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return true;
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

  /** Call destroy() on all loaded plugin modules with error isolation and clear internal state. */
  async destroyAll(): Promise<void> {
    this.destroyGeneration++;
    const entries = Array.from(this.modules.entries());
    this.modules.clear();
    this.plugins.clear();
    this.activeTokens.clear();
    this.toolOwners.clear();
    this.skillOwners.clear();
    this.promptOwners.clear();

    await Promise.allSettled(
      entries.map(async ([name, mod]) => {
        if (typeof mod.destroy !== "function") return;
        try {
          await mod.destroy();
        } catch (err) {
          // Best-effort cleanup — isolate failure so other plugins still unload cleanly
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

  private unregisterOwners(pluginName: string): void {
    for (const [key, owner] of this.toolOwners) {
      if (owner === pluginName) this.toolOwners.delete(key);
    }
    for (const [key, owner] of this.skillOwners) {
      if (owner === pluginName) this.skillOwners.delete(key);
    }
    for (const [key, owner] of this.promptOwners) {
      if (owner === pluginName) this.promptOwners.delete(key);
    }
  }

  private async safeDestroy(module: PluginModule | undefined, pluginName: string): Promise<void> {
    if (!module || typeof module.destroy !== "function") return;
    try {
      await module.destroy();
    } catch (err) {
      await this.emitError(
        pluginName,
        `rollback destroy failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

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
   * and packages installed under node_modules) in deterministic sorted order.
   */
  private scanDirectory(dir: string): string[] {
    if (!existsSync(dir)) return [];

    const candidates: string[] = [];
    let hasNodeModules = false;
    try {
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const fullPath = join(dir, e.name);
        if (e.name === "node_modules") {
          hasNodeModules = true;
          continue;
        }
        if (this.isDirectoryLike(fullPath, e.isDirectory(), e.isSymbolicLink())) {
          candidates.push(fullPath);
        }
      }
      if (hasNodeModules) {
        candidates.push(...this.scanNodeModules(join(dir, "node_modules")));
      }
    } catch {
      return [];
    }
    return candidates;
  }

  private scanNodeModules(nmDir: string): string[] {
    const candidates: string[] = [];
    try {
      const entries = readdirSync(nmDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const fullPath = join(nmDir, e.name);
        if (e.name.startsWith("@") && this.isDirectoryLike(fullPath, e.isDirectory(), e.isSymbolicLink())) {
          try {
            const scoped = readdirSync(fullPath, { withFileTypes: true }).sort((a, b) =>
              a.name.localeCompare(b.name),
            );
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
   * Initialize a plugin: resolve its entry file, dynamic import, call init,
   * build/validate tools/skills/prompts, check collisions, and commit atomically.
   * Rolls back via destroy() if any step after init() fails.
   */
  private async initializePlugin(
    manifest: PluginManifest,
    pluginDir: string,
    gen: number,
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

      let isFile = false;
      try {
        isFile = statSync(realEntryPath).isFile();
      } catch {
        isFile = false;
      }
      if (!isFile) {
        throw new PluginError(
          `entry file is not a regular file: ${entryFile}`,
          manifest.name,
        );
      }

      try {
        const imported = await import(pathToFileURL(realEntryPath).href);
        const exported = imported.default !== undefined ? imported.default : imported;
        if (typeof exported !== "object" || exported === null || Array.isArray(exported)) {
          throw new PluginError("plugin entry must export an object", manifest.name);
        }
        module = exported as PluginModule;
      } catch (err) {
        if (err instanceof PluginError) throw err;
        throw new PluginError(
          `failed to import entry file: ${err instanceof Error ? err.message : String(err)}`,
          manifest.name,
          err,
        );
      }

      // Validate lifecycle hook types before invoking init()
      if (module.init !== undefined && typeof module.init !== "function") {
        throw new PluginError('plugin "init" export must be a function', manifest.name);
      }
      if (module.destroy !== undefined && typeof module.destroy !== "function") {
        throw new PluginError('plugin "destroy" export must be a function', manifest.name);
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

    // From this point on, init() has succeeded — roll back via destroy() on ANY failure
    // so no partially initialized plugin or stale registry entry is ever left behind.
    try {
      if (this.destroyGeneration !== gen) {
        throw new PluginError("loader destroyed during plugin initialization", manifest.name);
      }

      if (module?.tools !== undefined && !Array.isArray(module.tools)) {
        throw new PluginError('plugin "tools" export must be an array', manifest.name);
      }
      if (module?.skills !== undefined && !Array.isArray(module.skills)) {
        throw new PluginError('plugin "skills" export must be an array', manifest.name);
      }

      const loadToken = Symbol(manifest.name);
      const tools = this.buildTools(manifest, module, loadToken);
      const skills = this.buildSkills(manifest, module);
      const prompts = manifest.prompts ?? [];

      // Validate zero collisions across all already-loaded plugins BEFORE mutating any state
      for (const tool of tools) {
        const existingOwner = this.toolOwners.get(tool.name);
        if (existingOwner) {
          throw new PluginError(
            `tool "${tool.name}" collides with already-loaded plugin "${existingOwner}"`,
            manifest.name,
          );
        }
      }
      for (const skill of skills) {
        const existingOwner = this.skillOwners.get(skill.name);
        if (existingOwner) {
          throw new PluginError(
            `skill "${skill.name}" collides with already-loaded plugin "${existingOwner}"`,
            manifest.name,
          );
        }
      }
      for (const prompt of prompts) {
        const existingOwner = this.promptOwners.get(prompt.name);
        if (existingOwner) {
          throw new PluginError(
            `prompt "${prompt.name}" collides with already-loaded plugin "${existingOwner}"`,
            manifest.name,
          );
        }
      }

      const loaded: LoadedPlugin = {
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        path: pluginDir,
        manifest,
        module,
        tools,
        skills,
        prompts,
        config,
      };

      // Atomic synchronous commit — no awaits between mutations
      this.plugins.set(manifest.name, loaded);
      this.modules.set(manifest.name, module ?? {});
      this.activeTokens.set(manifest.name, loadToken);
      for (const tool of tools) this.toolOwners.set(tool.name, manifest.name);
      for (const skill of skills) this.skillOwners.set(skill.name, manifest.name);
      for (const prompt of prompts) this.promptOwners.set(prompt.name, manifest.name);

      return loaded;
    } catch (err) {
      await this.safeDestroy(module, manifest.name);
      throw err;
    }
  }

  /**
   * Build Tool objects from manifest declarations and module implementations.
   * Rejects duplicate or malformed tools within the plugin module.
   */
  private buildTools(
    manifest: PluginManifest,
    module: PluginModule | undefined,
    loadToken: symbol,
  ): Tool[] {
    const manifestTools = manifest.tools ?? [];
    const moduleTools = module?.tools ?? [];

    // Validate and index module tools by name (detecting intra-plugin duplicates)
    const moduleToolMap = new Map<string, PluginToolImpl>();
    for (let i = 0; i < moduleTools.length; i++) {
      const mt = moduleTools[i];
      if (!isPlainObject(mt)) {
        throw new PluginError(`module tools[${i}] must be an object`, manifest.name);
      }
      if (typeof mt.name !== "string" || !isValidPluginIdentifier(mt.name)) {
        throw new PluginError(
          `module tools[${i}] has invalid name "${String(mt.name)}"`,
          manifest.name,
        );
      }
      if (typeof mt.execute !== "function") {
        throw new PluginError(
          `module tool "${mt.name}" missing required execute() function`,
          manifest.name,
        );
      }
      if (mt.description !== undefined && typeof mt.description !== "string") {
        throw new PluginError(
          `module tool "${mt.name}" description must be a string`,
          manifest.name,
        );
      }
      if (mt.parameters !== undefined && !isPlainObject(mt.parameters)) {
        throw new PluginError(
          `module tool "${mt.name}" parameters must be an object`,
          manifest.name,
        );
      }
      if (
        mt.riskLevel !== undefined &&
        (typeof mt.riskLevel !== "string" || !VALID_RISK_LEVELS.has(mt.riskLevel))
      ) {
        throw new PluginError(
          `module tool "${mt.name}" riskLevel must be one of LOW, MEDIUM, HIGH, CRITICAL`,
          manifest.name,
        );
      }
      if (moduleToolMap.has(mt.name)) {
        throw new PluginError(
          `duplicate tool name "${mt.name}" in plugin module`,
          manifest.name,
        );
      }
      moduleToolMap.set(mt.name, mt as unknown as PluginToolImpl);
    }

    const wrapExecute = (
      rawExecute: Tool["execute"],
    ): Tool["execute"] => async (args, signal) => {
      if (this.activeTokens.get(manifest.name) !== loadToken) {
        return `Error: plugin "${manifest.name}" is not loaded`;
      }
      return rawExecute(args, signal);
    };

    const tools: Tool[] = [];
    const seenManifestNames = new Set<string>();

    for (const def of manifestTools) {
      if (seenManifestNames.has(def.name)) {
        throw new PluginError(
          `duplicate tool name "${def.name}" in manifest`,
          manifest.name,
        );
      }
      seenManifestNames.add(def.name);

      const namespacedName = `${manifest.name}__${def.name}`;
      const impl = moduleToolMap.get(def.name);

      const rawExecute: Tool["execute"] =
        impl?.execute ??
        (async () => `Error: plugin tool "${def.name}" has no implementation`);

      tools.push({
        name: namespacedName,
        description: def.description ?? impl?.description ?? `[Plugin:${manifest.name}] ${def.name}`,
        parameters: def.parameters ?? impl?.parameters ?? { type: "object", properties: {} },
        riskLevel: (def.riskLevel ?? impl?.riskLevel) as RiskLevel | undefined,
        execute: wrapExecute(rawExecute),
      });
    }

    // Also register validated module tools not declared in manifest (dynamic tools)
    for (const [name, impl] of moduleToolMap) {
      if (seenManifestNames.has(name)) continue;

      const namespacedName = `${manifest.name}__${name}`;
      tools.push({
        name: namespacedName,
        description: impl.description ?? `[Plugin:${manifest.name}] ${name}`,
        parameters: impl.parameters ?? { type: "object", properties: {} },
        riskLevel: impl.riskLevel as RiskLevel | undefined,
        execute: wrapExecute(impl.execute),
      });
    }

    return tools;
  }

  /**
   * Build and validate skill definitions from manifest + module.
   * Rejects malformed or duplicate skills within the plugin module.
   */
  private buildSkills(
    manifest: PluginManifest,
    module: PluginModule | undefined,
  ): PluginSkillDef[] {
    const skills: PluginSkillDef[] = [];
    const seen = new Set<string>();

    for (const s of manifest.skills ?? []) {
      if (seen.has(s.name)) {
        throw new PluginError(`duplicate skill name "${s.name}" in manifest`, manifest.name);
      }
      seen.add(s.name);
      skills.push(s);
    }

    const moduleSkills = module?.skills ?? [];
    const seenModuleSkills = new Set<string>();
    for (let i = 0; i < moduleSkills.length; i++) {
      const ms = moduleSkills[i];
      if (!isPlainObject(ms)) {
        throw new PluginError(`module skills[${i}] must be an object`, manifest.name);
      }
      if (typeof ms.name !== "string" || !isValidPluginIdentifier(ms.name)) {
        throw new PluginError(
          `module skills[${i}] has invalid name "${String(ms.name)}"`,
          manifest.name,
        );
      }
      if (typeof ms.handler !== "function") {
        throw new PluginError(
          `module skill "${ms.name}" missing required handler() function`,
          manifest.name,
        );
      }
      if (ms.description !== undefined && typeof ms.description !== "string") {
        throw new PluginError(
          `module skill "${ms.name}" description must be a string`,
          manifest.name,
        );
      }
      if (seenModuleSkills.has(ms.name)) {
        throw new PluginError(
          `duplicate skill name "${ms.name}" in plugin module`,
          manifest.name,
        );
      }
      seenModuleSkills.add(ms.name);

      if (!seen.has(ms.name)) {
        seen.add(ms.name);
        skills.push({
          name: ms.name,
          ...(ms.description !== undefined ? { description: ms.description } : {}),
        });
      }
    }

    return skills;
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
