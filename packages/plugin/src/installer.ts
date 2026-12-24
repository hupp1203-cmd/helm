// packages/plugin/src/installer.ts
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, join, relative, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { PluginError } from "./types.js";
import { readManifest } from "./manifest.js";

const execFileAsync = promisify(execFile);

const GLOBAL_PLUGIN_DIR = resolve(homedir(), ".helm", "plugins");

/** Validate an npm package specifier against option injection and control chars. */
function validatePackageSpec(npmPackage: string): string {
  const trimmed = npmPackage.trim();
  if (!trimmed) {
    throw new PluginError("package name must not be empty", npmPackage);
  }
  if (trimmed.startsWith("-")) {
    throw new PluginError(`invalid package specifier "${npmPackage}"`, npmPackage);
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new PluginError(`package specifier contains control characters`, npmPackage);
  }
  if (trimmed.includes("..")) {
    throw new PluginError(`package specifier must not contain ".."`, npmPackage);
  }
  return trimmed;
}

/**
 * Extract the bare npm package name from a package specifier such as
 * "foo@1.2.3", "@scope/bar@^2.0.0", or "foo".
 * Returns null for URLs / tarballs / local paths.
 */
function extractPackageName(spec: string): string | null {
  if (/^(?:file:|git\+|https?:|ssh:|\.\/|\/)/.test(spec) || spec.endsWith(".tgz")) {
    return null;
  }
  if (spec.startsWith("@")) {
    const slashIdx = spec.indexOf("/");
    if (slashIdx === -1) return null;
    const atIdx = spec.indexOf("@", slashIdx + 1);
    return atIdx === -1 ? spec : spec.slice(0, atIdx);
  }
  const atIdx = spec.indexOf("@");
  return atIdx === -1 ? spec : spec.slice(0, atIdx);
}

/** Check that `target` resolves strictly inside `root`. */
function isInsideDir(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Install a plugin from an npm package into the plugin directory.
 *
 * Runs `npm install --prefix <dir> -- <pkg>` (no shell) to install the package,
 * then validates that the installed directory has a valid plugin.json manifest.
 * Rolls back the installed directory on invalid manifest.
 */
export async function installPlugin(
  npmPackage: string,
  targetDir?: string,
): Promise<{ name: string; version: string; path: string }> {
  const spec = validatePackageSpec(npmPackage);
  const pluginDir = resolve(targetDir ?? GLOBAL_PLUGIN_DIR);

  // Ensure plugin directory exists
  if (!existsSync(pluginDir)) {
    mkdirSync(pluginDir, { recursive: true });
  }

  // Install the npm package into the plugin directory without shell interpolation
  try {
    await execFileAsync("npm", ["install", "--prefix", pluginDir, "--", spec], {
      timeout: 60_000,
    });
  } catch (err) {
    throw new PluginError(
      `npm install failed: ${err instanceof Error ? err.message : String(err)}`,
      spec,
      err,
    );
  }

  // npm install --prefix <dir> installs to <dir>/node_modules/<pkg-name>
  const nodeModulesDir = join(pluginDir, "node_modules");
  if (!existsSync(nodeModulesDir)) {
    throw new PluginError(
      "npm install completed but node_modules not found",
      spec,
    );
  }

  const installedDir = findInstalledPackage(nodeModulesDir, spec);
  if (!installedDir) {
    throw new PluginError(
      `package "${spec}" installed but not found in node_modules`,
      spec,
    );
  }

  // Validate full plugin.json manifest; roll back on failure
  try {
    const manifest = readManifest(installedDir);
    return {
      name: manifest.name,
      version: manifest.version,
      path: installedDir,
    };
  } catch (err) {
    try {
      rmSync(installedDir, { recursive: true, force: true });
    } catch {
      // Best-effort rollback
    }
    throw new PluginError(
      `installed package "${spec}" has invalid plugin.json: ${err instanceof Error ? err.message : String(err)}`,
      spec,
      err,
    );
  }
}

/**
 * List installed plugins inside a plugin directory (both direct subdirectories
 * and packages installed under node_modules).
 */
export function listInstalledPlugins(
  targetDir?: string,
): Array<{ name: string; version: string; description?: string; path: string }> {
  const pluginDir = resolve(targetDir ?? GLOBAL_PLUGIN_DIR);
  if (!existsSync(pluginDir)) return [];

  const results: Array<{ name: string; version: string; description?: string; path: string }> = [];
  const seen = new Set<string>();

  const inspectDir = (dir: string) => {
    if (!existsSync(join(dir, "plugin.json"))) return;
    try {
      const manifest = readManifest(dir);
      if (seen.has(manifest.name)) return;
      seen.add(manifest.name);
      results.push({
        name: manifest.name,
        version: manifest.version,
        ...(manifest.description !== undefined ? { description: manifest.description } : {}),
        path: dir,
      });
    } catch {
      // Skip invalid entries when listing
    }
  };

  try {
    for (const entry of readdirSync(pluginDir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      if (entry.name === "node_modules") {
        const nmDir = join(pluginDir, "node_modules");
        for (const nm of readdirSync(nmDir, { withFileTypes: true })) {
          if (nm.name.startsWith(".")) continue;
          if (nm.name.startsWith("@")) {
            const scopeDir = join(nmDir, nm.name);
            try {
              for (const s of readdirSync(scopeDir, { withFileTypes: true })) {
                inspectDir(join(scopeDir, s.name));
              }
            } catch { /* skip */ }
          } else {
            inspectDir(join(nmDir, nm.name));
          }
        }
      } else if (entry.isDirectory() || entry.isSymbolicLink()) {
        inspectDir(join(pluginDir, entry.name));
      }
    }
  } catch {
    return results;
  }

  return results.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Uninstall a plugin by manifest name (or directory/package name) from targetDir.
 * Returns true if a plugin was removed, false if not found.
 */
export async function uninstallPlugin(
  name: string,
  targetDir?: string,
): Promise<boolean> {
  const trimmed = name.trim();
  if (!trimmed || trimmed.includes("..")) {
    throw new PluginError(`invalid plugin name "${name}"`, name);
  }
  const pluginDir = resolve(targetDir ?? GLOBAL_PLUGIN_DIR);
  const installed = listInstalledPlugins(pluginDir);
  const match = installed.find((p) => p.name === trimmed);
  if (match && isInsideDir(pluginDir, match.path)) {
    // If installed inside node_modules, try npm uninstall cleanly first
    const nmDir = join(pluginDir, "node_modules");
    if (isInsideDir(nmDir, match.path)) {
      const pkgJsonPath = join(match.path, "package.json");
      let pkgName: string | undefined;
      if (existsSync(pkgJsonPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as { name?: unknown };
          if (typeof pkg.name === "string" && pkg.name.trim() && !pkg.name.startsWith("-")) {
            pkgName = pkg.name.trim();
          }
        } catch { /* fallback to rmSync */ }
      }
      if (pkgName) {
        try {
          await execFileAsync("npm", ["uninstall", "--prefix", pluginDir, "--", pkgName], {
            timeout: 30_000,
          });
        } catch {
          // Fall through to rmSync
        }
      }
    }
    if (existsSync(match.path)) {
      rmSync(match.path, { recursive: true, force: true });
    }
    return true;
  }

  // Fallback: direct folder under pluginDir or node_modules
  const candidates = [
    join(pluginDir, trimmed),
    join(pluginDir, "node_modules", trimmed),
  ];
  for (const candidate of candidates) {
    if (isInsideDir(pluginDir, candidate) && existsSync(candidate)) {
      rmSync(candidate, { recursive: true, force: true });
      return true;
    }
  }
  return false;
}

/**
 * Find an installed package directory in node_modules.
 * Handles scoped packages (@scope/name), versioned specs (pkg@1.0.0), and local tarballs/paths.
 */
function findInstalledPackage(nodeModulesDir: string, npmPackage: string): string | null {
  const pkgName = extractPackageName(npmPackage);
  if (pkgName) {
    const directPath = join(nodeModulesDir, pkgName);
    if (isInsideDir(nodeModulesDir, directPath) && existsSync(directPath)) {
      return directPath;
    }
    return null;
  }

  // For local/URL specs where the package name isn't obvious from the spec,
  // inspect package.json or plugin.json matching the directory basename.
  try {
    const entries = readdirSync(nodeModulesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.name.startsWith("@")) {
        const scopeDir = join(nodeModulesDir, entry.name);
        try {
          const scoped = readdirSync(scopeDir, { withFileTypes: true });
          for (const s of scoped) {
            const candidateDir = join(scopeDir, s.name);
            if (isPluginDir(candidateDir)) return candidateDir;
          }
        } catch { /* skip */ }
      } else {
        const candidateDir = join(nodeModulesDir, entry.name);
        if (isPluginDir(candidateDir)) return candidateDir;
      }
    }
  } catch { /* non-fatal */ }

  return null;
}

function isPluginDir(dir: string): boolean {
  return existsSync(join(dir, "plugin.json"));
}

