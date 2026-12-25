// packages/plugin/src/installer.ts
import { execFile } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { resolve, join, dirname, relative, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { PluginError } from "./types.js";
import { readManifest } from "./manifest.js";

const execFileAsync = promisify(execFile);

const GLOBAL_PLUGIN_DIR = resolve(homedir(), ".helm", "plugins");

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const UNSCOPED_NPM_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const SCOPED_NPM_NAME_RE = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const VERSION_OR_TAG_RE = /^[~^]?[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const PLUGIN_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const RESERVED_NAMES = new Set([
  "node_modules",
  "favicon.ico",
  "package.json",
  "package-lock.json",
]);
const ARCHIVE_SUFFIX_RE = /\.(?:tgz|tar\.gz|tar|zip)$/i;
const MAX_NPM_NAME_LENGTH = 214;
const MAX_VERSION_LENGTH = 128;

/** Check whether `name` is a strictly valid npm registry package name (unscoped or `@scope/name`). */
export function isValidNpmPackageName(name: string): boolean {
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_NPM_NAME_LENGTH) {
    return false;
  }
  if (CONTROL_CHARS_RE.test(name) || name.includes("..")) {
    return false;
  }
  if (RESERVED_NAMES.has(name) || ARCHIVE_SUFFIX_RE.test(name)) {
    return false;
  }
  if (name.startsWith("@")) {
    return SCOPED_NPM_NAME_RE.test(name);
  }
  return UNSCOPED_NPM_NAME_RE.test(name);
}

/**
 * Strictly validate an npm registry package specifier (`pkg`, `pkg@1.2.3`,
 * `@scope/pkg@^2.0.0`, `pkg@latest`).
 *
 * Rejects CLI flags (`--...`), shell metacharacters, whitespace, control
 * characters, path traversal (`..`), local paths (`./`, `/`), archives
 * (`.tgz`), GitHub shorthands (`owner/repo`), and arbitrary URLs
 * (`file:`, `http:`, `https:`, `git+`, `ssh:`, `npm:`).
 */
export function validatePackageSpec(npmPackage: string): string {
  if (typeof npmPackage !== "string") {
    throw new PluginError("package name must be a string", String(npmPackage));
  }
  const trimmed = npmPackage.trim();
  if (!trimmed) {
    throw new PluginError("package name must not be empty", npmPackage);
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new PluginError("invalid package specifier: contains control characters", npmPackage);
  }
  if (trimmed.startsWith("-")) {
    throw new PluginError(`invalid package specifier "${npmPackage}"`, npmPackage);
  }
  if (trimmed.includes("..")) {
    throw new PluginError(`invalid package specifier "${npmPackage}": must not contain ".."`, npmPackage);
  }
  // Reject whitespace and any URL / shell / glob metacharacters up front
  if (/[\s:;&|`$<>\\'"!()*?{}\[\]#]/.test(trimmed)) {
    throw new PluginError(`invalid package specifier "${npmPackage}"`, npmPackage);
  }

  let pkgName: string;
  let versionSpec: string | undefined;

  if (trimmed.startsWith("@")) {
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx === -1) {
      throw new PluginError(`invalid package specifier "${npmPackage}"`, npmPackage);
    }
    const atIdx = trimmed.indexOf("@", slashIdx + 1);
    if (atIdx === -1) {
      pkgName = trimmed;
    } else {
      pkgName = trimmed.slice(0, atIdx);
      versionSpec = trimmed.slice(atIdx + 1);
    }
  } else {
    const atIdx = trimmed.indexOf("@");
    if (atIdx === -1) {
      pkgName = trimmed;
    } else {
      pkgName = trimmed.slice(0, atIdx);
      versionSpec = trimmed.slice(atIdx + 1);
    }
  }

  if (!isValidNpmPackageName(pkgName)) {
    throw new PluginError(`invalid package specifier "${npmPackage}"`, npmPackage);
  }

  if (versionSpec !== undefined) {
    if (
      versionSpec.length === 0 ||
      versionSpec.length > MAX_VERSION_LENGTH ||
      !VERSION_OR_TAG_RE.test(versionSpec)
    ) {
      throw new PluginError(`invalid package specifier "${npmPackage}"`, npmPackage);
    }
  }

  return trimmed;
}

/**
 * Extract the bare npm package name from a validated specifier such as
 * `"foo@1.2.3"`, `"@scope/bar@^2.0.0"`, or `"foo"`.
 */
function extractPackageName(spec: string): string {
  if (spec.startsWith("@")) {
    const slashIdx = spec.indexOf("/");
    const atIdx = spec.indexOf("@", slashIdx + 1);
    return atIdx === -1 ? spec : spec.slice(0, atIdx);
  }
  const atIdx = spec.indexOf("@");
  return atIdx === -1 ? spec : spec.slice(0, atIdx);
}

/** Validate and resolve the target plugin directory path. */
function resolveTargetDir(targetDir?: string): string {
  if (targetDir !== undefined) {
    if (typeof targetDir !== "string" || targetDir.trim() === "") {
      throw new PluginError("target plugin directory must be a non-empty string", String(targetDir));
    }
    if (CONTROL_CHARS_RE.test(targetDir)) {
      throw new PluginError("target plugin directory contains control characters", targetDir);
    }
  }
  return resolve(targetDir ?? GLOBAL_PLUGIN_DIR);
}

/** Check that `target` resolves strictly inside `root`. */
function isInsideDir(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function isDirectoryLike(fullPath: string, isDir: boolean, isSymlink: boolean): boolean {
  if (isDir) return true;
  if (!isSymlink) return false;
  try {
    return statSync(fullPath).isDirectory();
  } catch {
    return false;
  }
}

/** Best-effort removal of an empty `@scope` parent directory under `nodeModulesDir`. */
function cleanupEmptyScopeDir(nodeModulesDir: string, pkgDir: string): void {
  const parent = dirname(pkgDir);
  if (parent === resolve(nodeModulesDir) || !isInsideDir(nodeModulesDir, parent)) {
    return;
  }
  try {
    if (existsSync(parent) && readdirSync(parent).length === 0) {
      rmdirSync(parent);
    }
  } catch {
    // Best-effort cleanup
  }
}

/** Best-effort removal of a freshly created directory if nothing remains inside it. */
function cleanupIfEmpty(dir: string): void {
  try {
    if (existsSync(dir) && readdirSync(dir).length === 0) {
      rmdirSync(dir);
    }
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Install a plugin from an npm package into the plugin directory.
 *
 * Runs `npm install --prefix <dir> --ignore-scripts --no-audit --no-fund -- <pkg>`
 * (no shell) to install the package, then validates that the installed directory
 * has a valid plugin.json manifest. Rolls back cleanly on invalid manifest.
 */
export async function installPlugin(
  npmPackage: string,
  targetDir?: string,
): Promise<{ name: string; version: string; path: string }> {
  const spec = validatePackageSpec(npmPackage);
  const pkgName = extractPackageName(spec);
  const pluginDir = resolveTargetDir(targetDir);

  // Ensure plugin directory exists
  const createdPluginDir = !existsSync(pluginDir);
  if (createdPluginDir) {
    mkdirSync(pluginDir, { recursive: true });
  }

  // Install the npm package into the plugin directory without shell interpolation
  // or lifecycle script execution.
  try {
    await execFileAsync(
      "npm",
      ["install", "--prefix", pluginDir, "--ignore-scripts", "--no-audit", "--no-fund", "--", spec],
      {
        timeout: 60_000,
        cwd: pluginDir,
      },
    );
  } catch (err) {
    if (createdPluginDir) cleanupIfEmpty(pluginDir);
    throw new PluginError(
      `npm install failed: ${err instanceof Error ? err.message : String(err)}`,
      spec,
      err,
    );
  }

  // npm install --prefix <dir> installs to <dir>/node_modules/<pkg-name>
  const nodeModulesDir = join(pluginDir, "node_modules");
  if (!existsSync(nodeModulesDir)) {
    if (createdPluginDir) cleanupIfEmpty(pluginDir);
    throw new PluginError(
      "npm install completed but node_modules not found",
      spec,
    );
  }

  const installedDir = join(nodeModulesDir, pkgName);
  if (!isInsideDir(nodeModulesDir, installedDir) || !existsSync(installedDir)) {
    throw new PluginError(
      `package "${spec}" installed but not found in node_modules`,
      spec,
    );
  }

  // Ensure installed package directory does not escape node_modules via symlink
  let realNodeModules: string;
  let realInstalled: string;
  try {
    realNodeModules = realpathSync(nodeModulesDir);
    realInstalled = realpathSync(installedDir);
  } catch (err) {
    await rollbackInstalledPackage(pluginDir, nodeModulesDir, installedDir, pkgName);
    throw new PluginError(
      `failed to resolve installed package path: ${err instanceof Error ? err.message : String(err)}`,
      spec,
      err,
    );
  }
  if (!isInsideDir(realNodeModules, realInstalled)) {
    await rollbackInstalledPackage(pluginDir, nodeModulesDir, installedDir, pkgName);
    throw new PluginError(
      `installed package "${spec}" escapes node_modules via symlink`,
      spec,
    );
  }

  // Validate full plugin.json manifest; roll back cleanly on failure
  try {
    const manifest = readManifest(installedDir);
    return {
      name: manifest.name,
      version: manifest.version,
      path: installedDir,
    };
  } catch (err) {
    await rollbackInstalledPackage(pluginDir, nodeModulesDir, installedDir, pkgName);
    if (createdPluginDir) cleanupIfEmpty(pluginDir);
    throw new PluginError(
      `installed package "${spec}" has invalid plugin.json: ${err instanceof Error ? err.message : String(err)}`,
      spec,
      err,
    );
  }
}

async function rollbackInstalledPackage(
  pluginDir: string,
  nodeModulesDir: string,
  installedDir: string,
  pkgName: string,
): Promise<void> {
  try {
    await execFileAsync(
      "npm",
      ["uninstall", "--prefix", pluginDir, "--ignore-scripts", "--", pkgName],
      {
        timeout: 30_000,
        cwd: pluginDir,
      },
    );
  } catch {
    // Fall through to rmSync
  }
  if (isInsideDir(nodeModulesDir, installedDir) && existsSync(installedDir)) {
    try {
      rmSync(installedDir, { recursive: true, force: true });
    } catch {
      // Best-effort rollback
    }
  }
  cleanupEmptyScopeDir(nodeModulesDir, installedDir);
}

/**
 * List installed plugins inside a plugin directory (both direct subdirectories
 * and packages installed under node_modules).
 */
export function listInstalledPlugins(
  targetDir?: string,
): Array<{ name: string; version: string; description?: string; path: string }> {
  const pluginDir = resolveTargetDir(targetDir);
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
    const entries = readdirSync(pluginDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    let hasNodeModules = false;

    // Scan direct plugin subdirectories first (deterministic priority)
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.name === "node_modules") {
        hasNodeModules = true;
        continue;
      }
      const fullPath = join(pluginDir, entry.name);
      if (isDirectoryLike(fullPath, entry.isDirectory(), entry.isSymbolicLink())) {
        inspectDir(fullPath);
      }
    }

    // Then scan node_modules (isolated so a non-directory node_modules never aborts listing)
    if (hasNodeModules) {
      const nmDir = join(pluginDir, "node_modules");
      try {
        const nmEntries = readdirSync(nmDir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        for (const nm of nmEntries) {
          if (nm.name.startsWith(".")) continue;
          const nmPath = join(nmDir, nm.name);
          if (nm.name.startsWith("@") && isDirectoryLike(nmPath, nm.isDirectory(), nm.isSymbolicLink())) {
            try {
              const scopedEntries = readdirSync(nmPath, { withFileTypes: true }).sort((a, b) =>
                a.name.localeCompare(b.name),
              );
              for (const s of scopedEntries) {
                if (s.name.startsWith(".")) continue;
                const scopedPath = join(nmPath, s.name);
                if (isDirectoryLike(scopedPath, s.isDirectory(), s.isSymbolicLink())) {
                  inspectDir(scopedPath);
                }
              }
            } catch {
              // Skip unreadable scope directory
            }
          } else if (isDirectoryLike(nmPath, nm.isDirectory(), nm.isSymbolicLink())) {
            inspectDir(nmPath);
          }
        }
      } catch {
        // Skip unreadable or non-directory node_modules
      }
    }
  } catch {
    return results;
  }

  return results.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Uninstall a plugin by manifest name (or package name) from targetDir.
 * Returns true if a plugin was removed, false if not found.
 */
export async function uninstallPlugin(
  name: string,
  targetDir?: string,
): Promise<boolean> {
  if (typeof name !== "string") {
    throw new PluginError(`invalid plugin name "${String(name)}"`, String(name));
  }
  const trimmed = name.trim();
  const isValidName =
    trimmed.length > 0 &&
    !CONTROL_CHARS_RE.test(trimmed) &&
    !trimmed.startsWith("-") &&
    !trimmed.startsWith(".") &&
    !trimmed.includes("..") &&
    !RESERVED_NAMES.has(trimmed) &&
    (PLUGIN_NAME_RE.test(trimmed) || isValidNpmPackageName(trimmed));

  if (!isValidName) {
    throw new PluginError(`invalid plugin name "${name}"`, name);
  }

  const pluginDir = resolveTargetDir(targetDir);
  const nmDir = join(pluginDir, "node_modules");
  const installed = listInstalledPlugins(pluginDir);
  const match = installed.find((p) => p.name === trimmed);

  if (match && isInsideDir(pluginDir, match.path)) {
    // If installed inside node_modules, try npm uninstall cleanly first
    if (isInsideDir(nmDir, match.path)) {
      const pkgJsonPath = join(match.path, "package.json");
      let pkgName: string | undefined;
      if (existsSync(pkgJsonPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as { name?: unknown };
          if (typeof pkg.name === "string" && isValidNpmPackageName(pkg.name.trim())) {
            pkgName = pkg.name.trim();
          }
        } catch {
          // Fallback to rmSync
        }
      }
      if (pkgName) {
        try {
          await execFileAsync(
            "npm",
            ["uninstall", "--prefix", pluginDir, "--ignore-scripts", "--", pkgName],
            {
              timeout: 30_000,
              cwd: pluginDir,
            },
          );
        } catch {
          // Fall through to rmSync
        }
      }
    }
    if (existsSync(match.path)) {
      rmSync(match.path, { recursive: true, force: true });
    }
    if (isInsideDir(nmDir, match.path)) {
      cleanupEmptyScopeDir(nmDir, match.path);
    }
    return true;
  }

  // Fallback: direct plugin directory under pluginDir (unscoped) or node_modules
  const candidates = trimmed.startsWith("@")
    ? [join(nmDir, trimmed)]
    : [join(pluginDir, trimmed), join(nmDir, trimmed)];

  for (const candidate of candidates) {
    if (!isInsideDir(pluginDir, candidate) || !existsSync(candidate)) {
      continue;
    }
    try {
      const st = lstatSync(candidate);
      if (!st.isDirectory() && !st.isSymbolicLink()) {
        continue;
      }
    } catch {
      continue;
    }
    rmSync(candidate, { recursive: true, force: true });
    if (isInsideDir(nmDir, candidate)) {
      cleanupEmptyScopeDir(nmDir, candidate);
    }
    return true;
  }
  return false;
}

