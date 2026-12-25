// packages/plugin/src/manifest.ts
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { resolve, relative, isAbsolute } from "node:path";
import type { PluginManifest } from "./types.js";
import { PluginError } from "./types.js";

const MANIFEST_FILE = "plugin.json";
const VALID_RISK_LEVELS = new Set(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);
const PLUGIN_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_IDENTIFIER_LENGTH = 128;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInsideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Validate a tool, skill, prompt, or config identifier against traversal and prototype keys. */
export function isValidPluginIdentifier(name: string): boolean {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= MAX_IDENTIFIER_LENGTH &&
    IDENTIFIER_RE.test(name) &&
    !FORBIDDEN_KEYS.has(name)
  );
}

function validateMainEntry(rawMain: unknown, pluginDir: string): string {
  if (typeof rawMain !== "string" || rawMain.trim() === "") {
    throw new PluginError('"main" must be a non-empty string', pluginDir);
  }
  if (CONTROL_CHARS_RE.test(rawMain)) {
    throw new PluginError(`entry file contains control characters: ${rawMain}`, pluginDir);
  }
  if (
    isAbsolute(rawMain) ||
    rawMain.startsWith("/") ||
    rawMain.startsWith("\\") ||
    WINDOWS_DRIVE_RE.test(rawMain)
  ) {
    throw new PluginError(`entry file escapes plugin directory: ${rawMain}`, pluginDir);
  }
  const segments = rawMain.split(/[/\\]/);
  if (segments.some((seg) => seg === "..")) {
    throw new PluginError(`entry file escapes plugin directory: ${rawMain}`, pluginDir);
  }
  const normalizedPosix = rawMain.replace(/\\/g, "/");
  const virtualRoot = resolve("/__helm_plugin_root__");
  const resolvedEntry = resolve(virtualRoot, normalizedPosix);
  if (!isInsideDir(virtualRoot, resolvedEntry)) {
    throw new PluginError(`entry file escapes plugin directory: ${rawMain}`, pluginDir);
  }
  return rawMain;
}

/**
 * Read and validate a plugin manifest from a directory.
 *
 * Looks for `plugin.json` in the given directory path.
 * Returns the parsed manifest or throws PluginError on validation failure.
 */
export function readManifest(pluginDir: string): PluginManifest {
  const resolvedDir = resolve(pluginDir);
  const manifestPath = resolve(resolvedDir, MANIFEST_FILE);

  if (!existsSync(manifestPath)) {
    throw new PluginError(
      `manifest not found: ${manifestPath}`,
      pluginDir,
    );
  }

  // Prevent reading a symlinked plugin.json pointing outside pluginDir
  try {
    const realDir = realpathSync(resolvedDir);
    const realManifest = realpathSync(manifestPath);
    if (!isInsideDir(realDir, realManifest)) {
      throw new PluginError(
        `manifest escapes plugin directory via symlink: ${manifestPath}`,
        pluginDir,
      );
    }
  } catch (err) {
    if (err instanceof PluginError) throw err;
    throw new PluginError(
      `failed to resolve manifest path: ${err instanceof Error ? err.message : String(err)}`,
      pluginDir,
      err,
    );
  }

  let raw: string;
  try {
    raw = readFileSync(manifestPath, "utf-8");
  } catch (err) {
    throw new PluginError(
      `failed to read manifest: ${err instanceof Error ? err.message : String(err)}`,
      pluginDir,
      err,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new PluginError(
      `invalid JSON in manifest: ${err instanceof Error ? err.message : String(err)}`,
      pluginDir,
      err,
    );
  }

  return validateManifest(parsed, pluginDir);
}

/**
 * Validate a parsed JSON object as a PluginManifest.
 * Normalizes optional fields and checks required fields.
 */
export function validateManifest(raw: unknown, pluginDir: string): PluginManifest {
  if (!isPlainObject(raw)) {
    throw new PluginError("manifest must be a JSON object", pluginDir);
  }

  const obj = raw;

  // Required fields
  if (typeof obj.name !== "string" || obj.name.trim() === "") {
    throw new PluginError('manifest missing required field "name"', pluginDir);
  }
  if (typeof obj.version !== "string" || obj.version.trim() === "") {
    throw new PluginError('manifest missing required field "version"', pluginDir);
  }

  // Validate plugin name format (lowercase, hyphens, no spaces, bounded, non-reserved)
  if (
    !PLUGIN_NAME_RE.test(obj.name) ||
    obj.name.length > MAX_IDENTIFIER_LENGTH ||
    FORBIDDEN_KEYS.has(obj.name)
  ) {
    throw new PluginError(
      `invalid plugin name "${obj.name}": must be lowercase alphanumeric with hyphens`,
      pluginDir,
    );
  }

  // Validate semver version format
  if (!SEMVER_RE.test(obj.version)) {
    throw new PluginError(
      `invalid plugin version "${obj.version}": must be valid semver (e.g. "1.0.0")`,
      pluginDir,
    );
  }

  const manifest: PluginManifest = {
    name: obj.name,
    version: obj.version,
  };

  // Optional fields — reject invalid types instead of silently dropping them
  if (obj.description !== undefined) {
    if (typeof obj.description !== "string") {
      throw new PluginError('"description" must be a string', pluginDir);
    }
    manifest.description = obj.description;
  }
  if (obj.main !== undefined) {
    manifest.main = validateMainEntry(obj.main, pluginDir);
  }

  // Tools array
  if (obj.tools !== undefined) {
    if (!Array.isArray(obj.tools)) {
      throw new PluginError('"tools" must be an array', pluginDir);
    }
    const seenToolNames = new Set<string>();
    manifest.tools = obj.tools.map((t, i) => {
      const def = validateToolDef(t, i, pluginDir);
      if (seenToolNames.has(def.name)) {
        throw new PluginError(`duplicate tool name "${def.name}" in manifest`, pluginDir);
      }
      seenToolNames.add(def.name);
      return def;
    });
  }

  // Skills array
  if (obj.skills !== undefined) {
    if (!Array.isArray(obj.skills)) {
      throw new PluginError('"skills" must be an array', pluginDir);
    }
    const seenSkillNames = new Set<string>();
    manifest.skills = obj.skills.map((s, i) => {
      const def = validateSkillDef(s, i, pluginDir);
      if (seenSkillNames.has(def.name)) {
        throw new PluginError(`duplicate skill name "${def.name}" in manifest`, pluginDir);
      }
      seenSkillNames.add(def.name);
      return def;
    });
  }

  // Prompts array
  if (obj.prompts !== undefined) {
    if (!Array.isArray(obj.prompts)) {
      throw new PluginError('"prompts" must be an array', pluginDir);
    }
    const seenPromptNames = new Set<string>();
    manifest.prompts = obj.prompts.map((p, i) => {
      const def = validatePromptDef(p, i, pluginDir);
      if (seenPromptNames.has(def.name)) {
        throw new PluginError(`duplicate prompt name "${def.name}" in manifest`, pluginDir);
      }
      seenPromptNames.add(def.name);
      return def;
    });
  }

  // Config array
  if (obj.config !== undefined) {
    if (!Array.isArray(obj.config)) {
      throw new PluginError('"config" must be an array', pluginDir);
    }
    const seenConfigKeys = new Set<string>();
    manifest.config = obj.config.map((c, i) => {
      const def = validateConfigDef(c, i, pluginDir);
      if (seenConfigKeys.has(def.key)) {
        throw new PluginError(`duplicate config key "${def.key}" in manifest`, pluginDir);
      }
      seenConfigKeys.add(def.key);
      return def;
    });
  }

  return manifest;
}

function validateToolDef(
  raw: unknown,
  index: number,
  pluginDir: string,
): PluginManifest["tools"] extends (infer T)[] | undefined ? T : never {
  if (!isPlainObject(raw)) {
    throw new PluginError(`tools[${index}] must be an object`, pluginDir);
  }
  const obj = raw;
  if (typeof obj.name !== "string" || obj.name.trim() === "") {
    throw new PluginError(`tools[${index}] missing required field "name"`, pluginDir);
  }
  if (!isValidPluginIdentifier(obj.name)) {
    throw new PluginError(
      `tools[${index}].name "${obj.name}" must be a valid identifier (alphanumeric, hyphens, underscores)`,
      pluginDir,
    );
  }
  const def: { name: string; description?: string; parameters?: Record<string, unknown>; riskLevel?: string } = {
    name: obj.name,
  };
  if (obj.description !== undefined) {
    if (typeof obj.description !== "string") {
      throw new PluginError(`tools[${index}].description must be a string`, pluginDir);
    }
    def.description = obj.description;
  }
  if (obj.parameters !== undefined) {
    if (!isPlainObject(obj.parameters)) {
      throw new PluginError(`tools[${index}].parameters must be an object`, pluginDir);
    }
    def.parameters = obj.parameters;
  }
  if (obj.riskLevel !== undefined) {
    if (typeof obj.riskLevel !== "string" || !VALID_RISK_LEVELS.has(obj.riskLevel)) {
      throw new PluginError(
        `tools[${index}].riskLevel must be one of LOW, MEDIUM, HIGH, CRITICAL`,
        pluginDir,
      );
    }
    def.riskLevel = obj.riskLevel;
  }
  return def as PluginManifest["tools"] extends (infer T)[] | undefined ? T : never;
}

function validateSkillDef(
  raw: unknown,
  index: number,
  pluginDir: string,
): PluginManifest["skills"] extends (infer T)[] | undefined ? T : never {
  if (!isPlainObject(raw)) {
    throw new PluginError(`skills[${index}] must be an object`, pluginDir);
  }
  const obj = raw;
  if (typeof obj.name !== "string" || obj.name.trim() === "") {
    throw new PluginError(`skills[${index}] missing required field "name"`, pluginDir);
  }
  if (!isValidPluginIdentifier(obj.name)) {
    throw new PluginError(
      `skills[${index}].name "${obj.name}" must be a valid identifier (alphanumeric, hyphens, underscores)`,
      pluginDir,
    );
  }
  const def: { name: string; description?: string } = { name: obj.name };
  if (obj.description !== undefined) {
    if (typeof obj.description !== "string") {
      throw new PluginError(`skills[${index}].description must be a string`, pluginDir);
    }
    def.description = obj.description;
  }
  return def as PluginManifest["skills"] extends (infer T)[] | undefined ? T : never;
}

function validatePromptDef(
  raw: unknown,
  index: number,
  pluginDir: string,
): PluginManifest["prompts"] extends (infer T)[] | undefined ? T : never {
  if (!isPlainObject(raw)) {
    throw new PluginError(`prompts[${index}] must be an object`, pluginDir);
  }
  const obj = raw;
  if (typeof obj.name !== "string" || obj.name.trim() === "") {
    throw new PluginError(`prompts[${index}] missing required field "name"`, pluginDir);
  }
  if (!isValidPluginIdentifier(obj.name)) {
    throw new PluginError(
      `prompts[${index}].name "${obj.name}" must be a valid identifier (alphanumeric, hyphens, underscores)`,
      pluginDir,
    );
  }
  const def: { name: string; description?: string; template?: string } = { name: obj.name };
  if (obj.description !== undefined) {
    if (typeof obj.description !== "string") {
      throw new PluginError(`prompts[${index}].description must be a string`, pluginDir);
    }
    def.description = obj.description;
  }
  if (obj.template !== undefined) {
    if (typeof obj.template !== "string") {
      throw new PluginError(`prompts[${index}].template must be a string`, pluginDir);
    }
    def.template = obj.template;
  }
  return def as PluginManifest["prompts"] extends (infer T)[] | undefined ? T : never;
}

function validateConfigDef(
  raw: unknown,
  index: number,
  pluginDir: string,
): PluginManifest["config"] extends (infer T)[] | undefined ? T : never {
  if (!isPlainObject(raw)) {
    throw new PluginError(`config[${index}] must be an object`, pluginDir);
  }
  const obj = raw;
  if (typeof obj.key !== "string" || obj.key.trim() === "") {
    throw new PluginError(`config[${index}] missing required field "key"`, pluginDir);
  }
  if (!isValidPluginIdentifier(obj.key)) {
    throw new PluginError(
      `config[${index}].key "${obj.key}" must be a valid identifier (alphanumeric, hyphens, underscores)`,
      pluginDir,
    );
  }
  const def: { key: string; description?: string; required?: boolean; default?: unknown } = {
    key: obj.key,
  };
  if (obj.description !== undefined) {
    if (typeof obj.description !== "string") {
      throw new PluginError(`config[${index}].description must be a string`, pluginDir);
    }
    def.description = obj.description;
  }
  if (obj.required !== undefined) {
    if (typeof obj.required !== "boolean") {
      throw new PluginError(`config[${index}].required must be a boolean`, pluginDir);
    }
    def.required = obj.required;
  }
  if (obj.default !== undefined) def.default = obj.default;
  return def as PluginManifest["config"] extends (infer T)[] | undefined ? T : never;
}
