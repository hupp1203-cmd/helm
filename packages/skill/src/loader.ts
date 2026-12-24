// packages/skill/src/loader.ts
import { readdirSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, basename } from "node:path";
import { pathToFileURL } from "node:url";
import type { Skill } from "./types.js";

const GLOBAL_SKILL_DIR = resolve(homedir(), ".helm", "skills");

function projectSkillDir(): string {
  return resolve(process.cwd(), ".helm", "skills");
}

/** Result of loading a single skill file. */
export interface SkillLoadResult {
  skillName: string;
  status: "loaded" | "failed";
  error?: string;
}

/** Load result with the actual Skill object. */
export interface SkillLoadEntry {
  skill?: Skill;
  result: SkillLoadResult;
}

/**
 * Scan skill directories for .ts/.js files, dynamic-import each,
 * and return Skill objects.
 *
 * Each file must have an ESM default export conforming to the Skill interface.
 */
export async function loadUserSkills(extraDirs?: string[]): Promise<SkillLoadEntry[]> {
  const dirs: string[] = [];
  const addDir = (d: string) => {
    const normalized = resolve(d);
    if (existsSync(normalized) && !dirs.includes(normalized)) {
      dirs.push(normalized);
    }
  };
  addDir(projectSkillDir());
  addDir(GLOBAL_SKILL_DIR);
  if (extraDirs) {
    for (const d of extraDirs) {
      addDir(d);
    }
  }

  const entries: SkillLoadEntry[] = [];

  for (const dir of dirs) {
    const files = scanSkillFiles(dir);
    for (const file of files) {
      const entry = await loadSkillFile(file);
      entries.push(entry);
    }
  }

  return entries;
}

/**
 * Load a single skill file. Returns the Skill object or error.
 */
export async function loadSkillFile(filePath: string): Promise<SkillLoadEntry> {
  const resolvedPath = resolve(filePath);
  const fileName = basename(resolvedPath) || resolvedPath;
  try {
    const imported = await import(pathToFileURL(resolvedPath).href);
    const mod = imported.default ?? imported;

    if (typeof mod !== "object" || mod === null) {
      return { result: { skillName: fileName, status: "failed", error: "default export must be an object" } };
    }

    if (typeof mod.name !== "string" || mod.name.trim() === "") {
      return { result: { skillName: fileName, status: "failed", error: 'missing required field "name"' } };
    }
    const cleanName = mod.name.trim().startsWith("/") ? mod.name.trim().slice(1).trim() : mod.name.trim();
    if (!cleanName || /\s/.test(cleanName)) {
      return {
        result: {
          skillName: fileName,
          status: "failed",
          error: `invalid skill name "${mod.name}": must be non-empty without whitespace`,
        },
      };
    }
    if (typeof mod.handler !== "function") {
      return { result: { skillName: fileName, status: "failed", error: 'missing required field "handler" (must be a function)' } };
    }

    const skill: Skill = {
      name: cleanName,
      description: typeof mod.description === "string" ? mod.description : "User skill",
      handler: mod.handler,
    };

    return { skill, result: { skillName: skill.name, status: "loaded" } };
  } catch (err) {
    return {
      result: {
        skillName: fileName,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

/**
 * Scan a directory for skill files (.ts, .js), including symlinked files.
 * Returns absolute paths.
 */
function scanSkillFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      if (!e.name.endsWith(".ts") && !e.name.endsWith(".js")) continue;
      const fullPath = join(dir, e.name);
      if (e.isFile()) {
        files.push(fullPath);
      } else if (e.isSymbolicLink()) {
        try {
          if (statSync(fullPath).isFile()) files.push(fullPath);
        } catch { /* skip broken symlink */ }
      }
    }
    return files;
  } catch {
    return [];
  }
}
