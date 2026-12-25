// packages/skill/src/loader.ts
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, basename, extname } from "node:path";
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

/** Parsed YAML frontmatter + Markdown body from a `.md` user skill file. */
export interface ParsedSkillFrontmatter {
  frontmatter: Record<string, string>;
  body: string;
}

/**
 * Parse optional YAML frontmatter (`--- ... ---`) from a Markdown skill file.
 * Supports UTF-8 BOM, CRLF/LF line endings, quoted values, and colons inside values.
 */
export function parseSkillFrontmatter(raw: string): ParsedSkillFrontmatter {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n") && normalized !== "---") {
    return { frontmatter: {}, body: normalized };
  }

  const lines = normalized.split("\n");
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "---") {
      closeIdx = i;
      break;
    }
  }

  // Unclosed frontmatter fence — treat entire document as plain body
  if (closeIdx === -1) {
    return { frontmatter: {}, body: normalized };
  }

  const frontmatter: Record<string, string> = {};
  for (let i = 1; i < closeIdx; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith("#")) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    let val = line.slice(colonIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    if (key) {
      frontmatter[key] = val;
    }
  }

  const body = lines.slice(closeIdx + 1).join("\n").replace(/^\n+/, "");
  return { frontmatter, body };
}

function cleanSkillName(raw: string): string {
  return raw.trim().replace(/^\/+/, "").trim();
}

function loadMarkdownSkillFile(resolvedPath: string, fileName: string): SkillLoadEntry {
  const raw = readFileSync(resolvedPath, "utf-8");
  const { frontmatter, body } = parseSkillFrontmatter(raw);
  const trimmedBody = body.trim();
  if (!trimmedBody) {
    return {
      result: {
        skillName: fileName,
        status: "failed",
        error: "markdown skill body must not be empty",
      },
    };
  }

  const fallbackName = basename(resolvedPath, extname(resolvedPath));
  const rawName = frontmatter.name ?? fallbackName;
  const cleanName = cleanSkillName(rawName);
  if (!cleanName || /\s/.test(cleanName)) {
    return {
      result: {
        skillName: fileName,
        status: "failed",
        error: `invalid skill name "${rawName}": must be non-empty without whitespace`,
      },
    };
  }

  const description = frontmatter.description?.trim() || "User prompt skill";
  const skill: Skill = {
    name: cleanName,
    description,
    handler: async (input) => {
      const trimmedInput = input.trim();
      if (/\$ARGUMENTS|\{\{input\}\}/.test(trimmedBody)) {
        return trimmedBody.replace(/\$ARGUMENTS|\{\{input\}\}/g, () => trimmedInput);
      }
      return trimmedInput ? `${trimmedBody}\n\n${trimmedInput}` : trimmedBody;
    },
  };

  return { skill, result: { skillName: skill.name, status: "loaded" } };
}

/**
 * Scan skill directories for `.ts`, `.js`, `.mjs`, and `.md` files, load each,
 * and return Skill objects in deterministic priority order (project -> global -> extraDirs).
 *
 * JS/TS files must have an ESM default export conforming to the Skill interface.
 * Markdown files support optional YAML frontmatter (`name`, `description`) and prompt body.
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
 * Load a single skill file (`.ts`, `.js`, `.mjs`, or `.md`). Returns the Skill object or error.
 */
export async function loadSkillFile(filePath: string): Promise<SkillLoadEntry> {
  const resolvedPath = resolve(filePath);
  const fileName = basename(resolvedPath) || resolvedPath;
  try {
    if (resolvedPath.toLowerCase().endsWith(".md")) {
      return loadMarkdownSkillFile(resolvedPath, fileName);
    }

    const imported = await import(pathToFileURL(resolvedPath).href);
    const mod = imported.default ?? imported;

    if (typeof mod !== "object" || mod === null) {
      return { result: { skillName: fileName, status: "failed", error: "default export must be an object" } };
    }

    if (typeof mod.name !== "string" || mod.name.trim() === "") {
      return { result: { skillName: fileName, status: "failed", error: 'missing required field "name"' } };
    }
    const cleanName = cleanSkillName(mod.name);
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
      description: typeof mod.description === "string" && mod.description.trim()
        ? mod.description
        : "User skill",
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
 * Scan a directory for skill files (.ts, .js, .mjs, .md), including symlinked files.
 * Skips hidden files, TypeScript declaration files (.d.ts), and README.md.
 * Returns sorted absolute paths for deterministic loading order.
 */
function scanSkillFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const lower = e.name.toLowerCase();
      if (lower.endsWith(".d.ts") || lower === "readme.md") continue;
      if (
        !lower.endsWith(".ts") &&
        !lower.endsWith(".js") &&
        !lower.endsWith(".mjs") &&
        !lower.endsWith(".md")
      ) {
        continue;
      }
      const fullPath = join(dir, e.name);
      if (e.isFile()) {
        files.push(fullPath);
      } else if (e.isSymbolicLink()) {
        try {
          if (statSync(fullPath).isFile()) files.push(fullPath);
        } catch { /* skip broken symlink */ }
      }
    }
    return files.sort();
  } catch {
    return [];
  }
}
