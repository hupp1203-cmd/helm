// packages/prompt/src/prompt-loader.ts

import { readFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, relative, isAbsolute, sep } from "node:path";

/**
 * Prompt loader with layered file resolution.
 *
 * Lookup order:
 *   1. Project-level: .helm/prompts/<name>.tpl
 *   2. Global-level:  ~/.helm/prompts/<name>.tpl
 *   3. Built-in default
 *
 * Per-provider: when loading "default", first try <provider>.tpl, fallback to default.tpl.
 */

const DANGEROUS_VAR_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface PromptLoaderOptions {
  /** Project root directory (for .helm/prompts/). */
  projectRoot?: string;
  /** Home directory (for ~/.helm/prompts/). */
  homeDir?: string;
  /** Current provider name (for per-provider templates). */
  providerName?: string;
}

export interface ParsedOutputStyle {
  name?: string;
  description?: string;
  body: string;
  keepCodingInstructions: boolean;
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith("../") &&
    !isAbsolute(rel)
  );
}

/**
 * Validate a logical template/style name before joining with a base directory.
 * Rejects empty names, null bytes, backslashes, absolute paths, dot segments,
 * and bare extensions like ".tpl" or ".md".
 */
function isSafeRelativeName(name: string, ext: string): boolean {
  if (!name || name.trim() !== name) return false;
  if (name.includes("\0") || name.includes("\\")) return false;
  if (isAbsolute(name)) return false;

  const segments = name.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return false;
  }

  const last = segments[segments.length - 1]!;
  const stem = last.endsWith(ext) ? last.slice(0, -ext.length) : last;
  if (!stem || stem === "." || stem === "..") return false;

  return true;
}

/** Parse a single-line YAML scalar, unquoting matched quotes and stripping inline comments. */
function parseYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    let result = "";
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (ch === "\\" && i + 1 < trimmed.length) {
        result += trimmed[i + 1]!;
        i++;
      } else if (ch === '"') {
        const rest = trimmed.slice(i + 1).trim();
        if (rest === "" || rest.startsWith("#")) {
          return result;
        }
        break;
      } else {
        result += ch;
      }
    }
  } else if (trimmed.startsWith("'")) {
    let result = "";
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (ch === "'") {
        if (trimmed[i + 1] === "'") {
          result += "'";
          i++;
        } else {
          const rest = trimmed.slice(i + 1).trim();
          if (rest === "" || rest.startsWith("#")) {
            return result;
          }
          break;
        }
      } else {
        result += ch;
      }
    }
  }
  const commentIdx = trimmed.search(/\s+#/);
  return (commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx)).trim();
}

export class PromptLoader {
  private projectRoot: string;
  private homeDir: string;
  private providerName: string;

  constructor(options: PromptLoaderOptions = {}) {
    this.projectRoot = options.projectRoot ?? process.cwd();
    this.homeDir = options.homeDir ?? homedir();
    this.providerName = options.providerName ?? "default";
  }

  /** Create an independent copy of this loader with identical options. */
  clone(): PromptLoader {
    return new PromptLoader({
      projectRoot: this.projectRoot,
      homeDir: this.homeDir,
      providerName: this.providerName,
    });
  }

  /** Update the current provider name used for per-provider template resolution. */
  setProviderName(providerName: string): void {
    this.providerName = providerName || "default";
  }

  /**
   * Load a prompt template by name.
   * For "default", tries provider-specific template first then falls back to "default".
   * For explicit names (e.g. "coding"), resolves only the requested name.
   */
  loadTemplate(name: string): string | null {
    if (!isSafeRelativeName(name, ".tpl")) {
      return null;
    }

    if (name === "default" && this.providerName !== "default") {
      const providerTemplate = this.resolveTemplate(this.providerName);
      if (providerTemplate !== null) return providerTemplate;
    }

    return this.resolveTemplate(name);
  }

  /**
   * Load a prompt template directly from an explicit file path (e.g. `--prompt-file`).
   * Returns null if the file does not exist, is a directory, or cannot be read.
   */
  loadTemplateFile(filePath: string): string | null {
    if (!filePath || filePath.includes("\0")) return null;
    try {
      const resolved = resolve(filePath);
      if (!existsSync(resolved)) return null;
      if (!statSync(resolved).isFile()) return null;
      return readFileSync(resolved, "utf-8");
    } catch {
      return null;
    }
  }

  /**
   * Read a regular file confined strictly inside `baseDir` (blocks path traversal & symlink escape).
   */
  private readConfinedFile(baseDir: string, fileName: string): string | null {
    if (!fileName || fileName.includes("\0") || fileName.includes("\\")) {
      return null;
    }
    const resolvedBase = resolve(baseDir);
    const resolvedTarget = resolve(resolvedBase, fileName);
    if (!isInsideDir(resolvedBase, resolvedTarget)) {
      return null;
    }
    try {
      if (!existsSync(resolvedTarget)) return null;
      const realBase = realpathSync(resolvedBase);
      const realTarget = realpathSync(resolvedTarget);
      if (!isInsideDir(realBase, realTarget)) {
        return null;
      }
      if (!statSync(realTarget).isFile()) {
        return null;
      }
      return readFileSync(realTarget, "utf-8");
    } catch {
      return null;
    }
  }

  /**
   * Resolve a template name to file content.
   * Searches project-level first, then global-level, with path/symlink traversal protection.
   */
  private resolveTemplate(name: string): string | null {
    if (!isSafeRelativeName(name, ".tpl")) {
      return null;
    }
    const fileName = name.endsWith(".tpl") ? name : `${name}.tpl`;

    // Project-level
    const projectBase = resolve(this.projectRoot, ".helm", "prompts");
    const projectContent = this.readConfinedFile(projectBase, fileName);
    if (projectContent !== null) {
      return projectContent;
    }

    // Global-level
    const globalBase = resolve(this.homeDir, ".helm", "prompts");
    return this.readConfinedFile(globalBase, fileName);
  }

  /**
   * Load an output style by name from .helm/output-styles/ or ~/.helm/output-styles/.
   */
  loadOutputStyle(name: string): ParsedOutputStyle | null {
    if (!isSafeRelativeName(name, ".md")) {
      return null;
    }
    const fileName = name.endsWith(".md") ? name : `${name}.md`;

    // Try project-level first
    const projectBase = resolve(this.projectRoot, ".helm", "output-styles");
    const projectContent = this.readConfinedFile(projectBase, fileName);
    if (projectContent !== null) {
      return this.parseOutputStyle(projectContent);
    }

    // Global-level
    const globalBase = resolve(this.homeDir, ".helm", "output-styles");
    const globalContent = this.readConfinedFile(globalBase, fileName);
    if (globalContent !== null) {
      return this.parseOutputStyle(globalContent);
    }

    return null;
  }

  /**
   * Parse output style markdown with optional YAML front-matter.
   * Supports UTF-8 BOM, CRLF/CR line endings, quoted values, inline comments,
   * and empty front-matter blocks in O(N) linear time.
   */
  private parseOutputStyle(content: string): ParsedOutputStyle {
    const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const lines = normalized.split("\n");

    if (!/^---[ \t]*$/.test(lines[0] ?? "")) {
      return { body: normalized.trim(), keepCodingInstructions: true };
    }

    let closeLineIdx = -1;
    for (let i = 1; i < lines.length; i++) {
      if (/^---[ \t]*$/.test(lines[i]!)) {
        closeLineIdx = i;
        break;
      }
    }

    if (closeLineIdx === -1) {
      return { body: normalized.trim(), keepCodingInstructions: true };
    }

    const frontMatterLines = lines.slice(1, closeLineIdx);
    const body = lines.slice(closeLineIdx + 1).join("\n").trim();
    let keepCodingInstructions = true;
    let name: string | undefined;
    let description: string | undefined;

    for (const rawLine of frontMatterLines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;

      const kvMatch = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!kvMatch) continue;

      const key = kvMatch[1]!.toLowerCase();
      const val = parseYamlScalar(kvMatch[2]!);

      if (key === "keep-coding-instructions" || key === "keep_coding_instructions") {
        const lower = val.toLowerCase();
        if (lower === "true" || lower === "false") {
          keepCodingInstructions = lower === "true";
        }
        continue;
      }
      if (key === "name" && val) {
        name = val;
        continue;
      }
      if (key === "description" && val) {
        description = val;
      }
    }

    return {
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? { description } : {}),
      body,
      keepCodingInstructions,
    };
  }

  /**
   * Load global and project vars.json files separately so callers can apply
   * proper layer precedence (PROJECT_FILE overrides GLOBAL_FILE).
   */
  loadVarsFilesLayered(): {
    global: Record<string, string> | null;
    project: Record<string, string> | null;
  } {
    const globalBase = resolve(this.homeDir, ".helm", "prompts");
    const projectBase = resolve(this.projectRoot, ".helm", "prompts");
    return {
      global: this.parseVarsFile(globalBase, "vars.json"),
      project: this.parseVarsFile(projectBase, "vars.json"),
    };
  }

  /**
   * Load variables from vars.json files merged (project overrides global).
   * Returns a null-prototype object or null if neither file exists/is valid.
   */
  loadVarsFile(): Record<string, string> | null {
    const layered = this.loadVarsFilesLayered();
    if (!layered.global && !layered.project) return null;
    const merged = Object.create(null) as Record<string, string>;
    if (layered.global) {
      Object.assign(merged, layered.global);
    }
    if (layered.project) {
      Object.assign(merged, layered.project);
    }
    return merged;
  }

  private parseVarsFile(baseDir: string, fileName: string): Record<string, string> | null {
    const content = this.readConfinedFile(baseDir, fileName);
    if (content === null) return null;
    try {
      const parsed: unknown = JSON.parse(content.replace(/^\uFEFF/, ""));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
      }
      const result = Object.create(null) as Record<string, string>;
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "string" && key.length > 0 && !DANGEROUS_VAR_KEYS.has(key)) {
          result[key] = value;
        }
      }
      return result;
    } catch {
      return null;
    }
  }
}
